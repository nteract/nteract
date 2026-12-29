// Deploy-while-open qualification against an isolated local workerd.
// Run through `node scripts/local-sharing-e2e.mjs --build-update`. The harness
// owns workerd and, on request over IPC, restarts it with the Worker and viewer
// assets moved to another build id: a deploy under an open tab.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import {
  launchSmokeBrowser,
  restartHost,
  keepListView,
  signIn as signInLocal,
  smokeEnv,
} from "./smoke-harness.ts";
import { MIN_VIEWER_PROTOCOL } from "../shared/build-identity.ts";
import { PRODUCT_NAME } from "../shared/product.ts";

const { origin, output } = await smokeEnv({ defaultOutput: "/tmp/pages-build-update-browser" });
assert.equal(typeof process.send, "function", "run through local-sharing-e2e.mjs --build-update");

const report = { completed: [], errors: [] };
const browser = await launchSmokeBrowser();
let owner, pageId, diagramId;

const deploy = (build) => restartHost({ build });
async function api(page, path, body) {
  return page.evaluate(
    async ({ path, body }) => {
      const response = await fetch(path, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return {
        status: response.status,
        build: response.headers.get("X-Pages-Build"),
        minViewerProtocol: response.headers.get("X-Pages-Min-Viewer-Protocol"),
        body: await response.json(),
      };
    },
    { path, body },
  );
}
const tool = (page, operation, args = {}) =>
  api(page, "/api/tools", { operation, arguments: args });
// Record the text of every red banner that appears, however briefly, so a
// deploy's restart can be checked for one after the fact.
const recordBanners = () => {
  window.__pagesBanners = [];
  const seen = new WeakSet();
  new MutationObserver(() => {
    for (const alert of document.querySelectorAll(
      '.error[role=alert], .app-error[role=alert], [data-slot="notice"][data-tone="error"][role="alert"]',
    )) {
      if (seen.has(alert)) continue;
      seen.add(alert);
      window.__pagesBanners.push(alert.textContent);
    }
  }).observe(document, { childList: true, subtree: true, characterData: true });
};
const redBanners = (page) => page.evaluate(() => window.__pagesBanners);
const signIn = (email) =>
  signInLocal(browser, origin, email, {
    viewport: null,
    initScripts: [recordBanners, keepListView],
    onError: (error) => report.errors.push(error.message),
  });
/** Click Reload (header action for optional update, or strip button when blocking) and wait for the document itself to be replaced. */
async function reloadFromBanner(page) {
  await page.evaluate(() => {
    window.__pagesBeforeReload = true;
  });
  const headerAction = page.locator(".build-update-action");
  if (await headerAction.isVisible()) {
    await headerAction.click();
  } else {
    await page.locator(".build-update").getByRole("button", { name: "Reload" }).click();
  }
  await expect
    .poll(() => page.evaluate(() => window.__pagesBeforeReload ?? false).catch(() => true), {
      timeout: 30000,
    })
    .toBe(false);
  await page.waitForLoadState("domcontentloaded");
}

/** The viewer's entry script as the current index.html names it. Every
 * hashed file is served immutable; index.html revalidates on each visit. */
async function viewerEntry() {
  const index = await fetch(`${origin}/`);
  assert.equal(index.headers.get("cache-control"), "no-cache");
  const src = /<script type="module" src="(\/app-[A-Z2-7]{8}\.js)">/.exec(await index.text())?.[1];
  assert.ok(src, "index.html loads a content-hashed app.js");
  const response = await fetch(origin + src);
  assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
  return { path: src, source: await response.text() };
}

const content = (page) => page.locator(".page-block wg-content");
const saved = (page) => page.locator(".save-status--saved");
const banner = (page) => page.locator(".build-update");
const paragraph = (page, text, options = {}) =>
  expect(content(page)).toHaveText(text, { useInnerText: true, ...options });
/** Where Wordgard's own selection and the DOM caret sit in the Page text. */
const carets = (page) =>
  content(page).evaluate((root) => {
    const editor = root.closest(".wordgard-document").wg;
    const { anchor, head } = editor.state.selection;
    const dom = getSelection();
    if (!dom?.isCollapsed || !root.contains(dom.focusNode)) return { anchor, head, dom: null };
    const after = document.createRange();
    after.selectNodeContents(root);
    after.setStart(dom.focusNode, dom.focusOffset);
    const domPos = editor.posAtDOM(dom.focusNode, dom.focusOffset);
    return {
      anchor,
      head,
      dom: domPos,
      atEnd: after.toString() === "",
      agree: anchor === head && head === domPos,
    };
  });
/** Focus the Page text with both carets after its last character.
 *
 * focus() puts the DOM caret at the start, and Wordgard reads that caret on its
 * next animation frame. A key pressed before then acts on Wordgard's own
 * selection, which sits at the end when the text arrived after the editor
 * mounted, so Mod-End does nothing and typed text lands at the DOM caret
 * (#4552). Give Wordgard up to a frame before the key, then wait until its
 * selection and the DOM caret agree at the end of the text. */
async function caretToEnd(page) {
  await content(page).focus({ timeout: 5000 });
  await expect(async () => {
    await page.evaluate(() =>
      Promise.race([
        new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]),
    );
    await page.keyboard.press("ControlOrMeta+End");
    await expect
      .poll(() => carets(page), { timeout: 2000 })
      .toMatchObject({ atEnd: true, agree: true });
  }).toPass({ timeout: 15000 });
}

try {
  owner = await signIn("dev@localhost");

  // Build A: the Worker and the viewer agree, so the tab stays quiet.
  const health = await api(owner, "/health");
  const buildA = health.body.build;
  assert.match(buildA, /^[0-9a-f]{12}$/);
  assert.equal(health.build, buildA);
  assert.equal(health.body.minViewerProtocol, MIN_VIEWER_PROTOCOL);
  const session = await api(owner, "/api/auth/session");
  assert.equal(session.build, buildA);
  assert.equal(session.minViewerProtocol, String(MIN_VIEWER_PROTOCOL));
  // The build id lives in app.js or one of the chunks it imports.
  const { source: entry } = await viewerEntry();
  const viewerSources = [
    entry,
    ...(await Promise.all(
      [...new Set(entry.match(/chunks\/[A-Z2-7]{8}\.js/g))].map(async (chunk) => {
        const response = await fetch(`${origin}/${chunk}`);
        assert.match(response.headers.get("content-type") ?? "", /javascript/, chunk);
        assert.match(response.headers.get("cache-control") ?? "", /immutable/, chunk);
        return response.text();
      }),
    )),
  ];
  assert.ok(
    viewerSources.some((source) => source.includes(JSON.stringify(buildA))),
    "viewer embeds the Worker's build",
  );
  const title = `Deploy fixture ${Date.now()}`;
  const created = await tool(owner, "create_page", {
    title,
    markdown: "Deploy garden.",
    nonce: crypto.randomUUID(),
  });
  assert.equal(created.status, 200);
  pageId = report.pageId = created.body.page_id;
  await owner.goto(`${origin}/p/${pageId}`);
  await expect(content(owner)).toContainText("Deploy garden.");
  await caretToEnd(owner);
  await owner.keyboard.insertText(" Before deploy.");
  await paragraph(owner, "Deploy garden. Before deploy.");
  await expect(saved(owner)).toBeVisible({ timeout: 30000 });
  await expect(banner(owner)).toHaveCount(0);
  report.completed.push(`Same build ${buildA}: /health, headers and viewer agree; no banner`);

  // Build B lands while the tab is open and an edit is in flight. The
  // reconnect's /api/connect response carries the new build.
  const buildB = buildA === "b".repeat(12) ? "c".repeat(12) : "b".repeat(12);
  const deployed = deploy(buildB);
  await expect(saved(owner)).toHaveCount(0, { timeout: 30000 });
  await owner.keyboard.insertText(" During deploy.");
  await paragraph(owner, "Deploy garden. Before deploy. During deploy.");
  await deployed;
  await expect(owner.locator(".build-update-action")).toContainText("Reload to update", {
    timeout: 60000,
  });
  await expect(banner(owner)).toHaveCount(0);
  await owner.screenshot({ path: `${output}/update-banner.png` });
  // An optional update never pauses editing.
  await expect(content(owner)).toHaveAttribute("contenteditable", "true");
  // The restart under the deploy showed Offline, never a red banner, and the
  // edit made during it saves.
  await expect(saved(owner)).toBeVisible({ timeout: 60000 });
  assert.deepEqual(await redBanners(owner), [], "the deploy's restart showed a red banner");

  // Leave the Page while receipts fail. After the drain it closes with its
  // IndexedDB checkpoint and the tab keeps only its title. Reload names it and
  // asks first; Open brings the checkpoint back and it syncs.
  await owner.route("**/api/saved?*", (route) => route.abort());
  await owner.keyboard.insertText(" Checkpointed.");
  await paragraph(owner, "Deploy garden. Before deploy. During deploy. Checkpointed.");
  await owner.getByRole("link", { name: PRODUCT_NAME, exact: true }).click();
  await expect(owner.getByRole("heading", { name: /^Home\b/, level: 1 })).toBeVisible();
  await owner.evaluate(() => {
    window.__pagesBeforeReload = true;
  });
  await owner.locator(".build-update-action").click();
  await expect(banner(owner)).toContainText(
    `Your edits to ${title} are saved in this browser. Open that Page here again and Pages will try to sync them.`,
    { timeout: 30000 },
  );
  await expect(banner(owner).getByRole("button", { name: "Reload anyway" })).toBeVisible();
  assert.equal(await owner.evaluate(() => window.__pagesBeforeReload), true, "no reload");
  await owner.screenshot({ path: `${output}/checkpointed-confirm.png` });
  await owner.unrouteAll({ behavior: "wait" });
  await banner(owner)
    .getByRole("button", { name: `Open ${title}` })
    .click();
  await paragraph(owner, "Deploy garden. Before deploy. During deploy. Checkpointed.", {
    timeout: 30000,
  });
  await expect(saved(owner)).toBeVisible({ timeout: 30000 });
  await expect(owner.locator(".build-update-action")).toContainText("Reload to update");
  report.completed.push(
    "Left a Page without its receipt: Reload named it and asked first; Open restored the checkpoint and saved it",
  );
  await caretToEnd(owner);

  // Leave the Page while its receipt is in flight, then Reload from the
  // library. The left Page keeps syncing, and Reload waits for its receipt.
  const receipts = { inFlight: 0, fulfilledAt: 0 };
  await owner.route("**/api/saved?*", async (route) => {
    receipts.inFlight++;
    try {
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await route.fulfill({ response });
      receipts.fulfilledAt = Date.now();
    } finally {
      receipts.inFlight--;
    }
  });
  await owner.keyboard.insertText(" After banner.");
  await paragraph(
    owner,
    "Deploy garden. Before deploy. During deploy. Checkpointed. After banner.",
  );
  await owner.getByRole("link", { name: PRODUCT_NAME, exact: true }).click();
  await expect(owner.getByRole("heading", { name: /^Home\b/, level: 1 })).toBeVisible();
  await expect.poll(() => receipts.inFlight, { timeout: 15000 }).toBeGreaterThan(0);
  let loadedAt = 0;
  owner.once("load", () => {
    loadedAt = Date.now();
  });
  const leftReload = reloadFromBanner(owner);
  await expect(owner.locator(".build-update-action")).toContainText("Saving edits…");
  await leftReload;
  assert.ok(
    receipts.fulfilledAt > 0 && loadedAt >= receipts.fulfilledAt,
    JSON.stringify({ ...receipts, loadedAt }),
  );
  await owner.unrouteAll({ behavior: "wait" });
  await expect(banner(owner)).toHaveCount(0);
  await owner.goto(`${origin}/p/${pageId}`);
  await paragraph(
    owner,
    "Deploy garden. Before deploy. During deploy. Checkpointed. After banner.",
    { timeout: 30000 },
  );
  assert.equal((await api(owner, "/health")).body.build, buildB);
  const afterUpdate = await tool(owner, "read_page", { page_id: pageId });
  assert.match(
    JSON.stringify(afterUpdate.body),
    /Before deploy\. During deploy\. Checkpointed\. After banner\./,
  );
  report.completed.push(
    `Deploy to ${buildB} under an open tab: no red banner through the restart; update banner on reconnect; Reload after leaving the Page waited for its receipt`,
  );

  // An unsent reply, then the Worker raises its protocol floor above this
  // viewer: edits pause, the draft stays reachable, Reload refuses until the
  // draft is discarded, and what the tab already accepted still saves.
  const authority = (await tool(owner, "read_page", { page_id: pageId })).body;
  const comment = await tool(owner, "manage_page_comment", {
    page_id: pageId,
    action: "add",
    node_id: authority.outline.entries[0].node_id,
    body: "Deploy thread",
    body_format: "plain",
    revision: authority.revision,
    nonce: crypto.randomUUID(),
  });
  assert.equal(comment.status, 200, JSON.stringify(comment.body));
  await owner.getByRole("button", { name: /^Comments/ }).click();
  await owner.locator(".thread-row", { hasText: "Deploy thread" }).click();
  const thread = owner.locator(".thread-view", { hasText: "Deploy thread" });
  await thread.getByRole("button", { name: "Reply", exact: true }).click();
  const reply = thread.getByRole("textbox", { name: "Reply", exact: true });
  await expect(reply).toBeFocused();
  await reply.pressSequentially("Unsent reply");
  await expect(content(owner)).toHaveAttribute("contenteditable", "true", { timeout: 15000 });
  await caretToEnd(owner);
  await owner.route(
    (url) => url.pathname.startsWith("/api/") || url.pathname === "/health",
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: { ...response.headers(), "x-pages-min-viewer-protocol": "999" },
      });
    },
  );
  await owner.keyboard.insertText(" Floor raised.");
  await paragraph(
    owner,
    "Deploy garden. Before deploy. During deploy. Checkpointed. After banner. Floor raised.",
  );
  await expect(banner(owner)).toContainText("App updated. This tab can't edit until you reload.", {
    timeout: 30000,
  });
  await expect(banner(owner)).toHaveAttribute("role", "alert");
  await expect(content(owner)).toHaveAttribute("contenteditable", "false");
  await expect(owner.getByRole("textbox", { name: "Page title" })).toHaveAttribute("readonly", "");
  await expect(saved(owner)).toBeVisible({ timeout: 30000 });
  await content(owner).click();
  await owner.keyboard.insertText(" Ignored.");
  await expect(content(owner)).not.toContainText("Ignored.");
  // The draft stays visible and read-only; it can't be sent from this tab.
  await expect(reply).toContainText("Unsent reply");
  await expect(reply).toHaveAttribute("contenteditable", "false");
  await expect(thread.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await owner.screenshot({ path: `${output}/required-banner.png` });
  await owner.evaluate(() => {
    window.__pagesBeforeReload = true;
  });
  await banner(owner).getByRole("button", { name: "Reload" }).click();
  await expect(banner(owner)).toContainText(
    "You have an unsent comment. Send or discard it before reloading.",
  );
  assert.equal(await owner.evaluate(() => window.__pagesBeforeReload), true, "no reload");
  await thread.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(thread.getByRole("button", { name: /^(Continue reply|Reply)$/ })).toHaveCount(0);
  await owner.unrouteAll({ behavior: "wait" });
  await reloadFromBanner(owner);
  await expect(content(owner)).toContainText("After banner. Floor raised.", { timeout: 30000 });
  await expect(content(owner)).not.toContainText("Ignored.");
  await expect(banner(owner)).toHaveCount(0);
  await expect(content(owner)).toHaveAttribute("contenteditable", "true", { timeout: 15000 });
  const afterFloor = await tool(owner, "read_page", { page_id: pageId });
  assert.match(JSON.stringify(afterFloor.body), /After banner\. Floor raised\./);
  assert.doesNotMatch(JSON.stringify(afterFloor.body), /Ignored|Unsent reply/);
  report.completed.push(
    "Protocol floor above the viewer: edits paused, unsent reply kept read-only and blocked Reload until discarded, accepted edit saved",
  );

  // app.js loads the editor chunk with a dynamic import. A deploy can retire
  // that chunk before the import runs; the server then answers its path with
  // the app's HTML, and the import fails. The shell still renders, the banner
  // asks for a reload, and the reload opens the Page. The deploy above moved
  // every hashed name, so read the current entry.
  const current = await viewerEntry();
  // Several panels load lazily. Identify the editor by its public export.
  const imports = [...current.source.matchAll(/import\("\.\/(chunks\/[A-Z2-7]{8}\.js)"\)/g)];
  let editorChunk;
  for (const [, chunk] of imports) {
    const response = await fetch(new URL(chunk, origin));
    if (/export\s*\{[^}]*\bPageSession\b/.test(await response.text())) {
      editorChunk = chunk;
      break;
    }
  }
  assert.ok(editorChunk, "app.js imports the PageSession editor chunk");
  const retired = (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: { "cache-control": "no-store" },
      body: "<!doctype html><title>Pages</title>",
    });
  const finalText =
    "Deploy garden. Before deploy. During deploy. Checkpointed. After banner. Floor raised.";

  // New Page while the editor chunk is still downloading, then Home: when the
  // chunk lands, the abandoned New Page must not create a draft. A created
  // draft lives in this browser first, so count the library's rows (local and
  // server Pages) as well as the server catalog.
  const library = owner.locator(".index-row-link");
  const untitled = async () => {
    // The account's own Pages as one list: Home (/) shows a Page in a Project
    // inside its Project.
    await owner.goto(`${origin}/?show=owned`);
    await expect(library.filter({ hasText: title })).toBeVisible({ timeout: 30000 });
    const rows = await library.filter({ hasText: "Untitled" }).count();
    const server = (await tool(owner, "list_pages")).body.pages.filter(
      (page) => page.title === "Untitled",
    ).length;
    return { rows, server };
  };
  const untitledBefore = await untitled();
  let releaseEditor;
  const editorHeld = new Promise((resolve) => (releaseEditor = resolve));
  await owner.route(`**/${editorChunk}`, async (route) => {
    await editorHeld;
    await route.fallback();
  });
  await owner.goto(origin);
  // The header's New menu; its first choice is a Page.
  const newPage = owner.locator("header details.header-new .menu-popover button").first();
  await owner.locator("header details.header-new > summary").click();
  await newPage.click();
  await expect(newPage).toBeDisabled();
  await owner.getByRole("link", { name: PRODUCT_NAME, exact: true }).click();
  releaseEditor();
  await expect(newPage).toBeEnabled({ timeout: 30000 });
  // The editor opens a Page once its chunk lands, so the abandoned create has
  // had its chance to run.
  await library.filter({ hasText: title }).click();
  await paragraph(owner, finalText, { timeout: 30000 });
  await expect(owner.getByRole("textbox", { name: "Page title" })).toHaveValue(title);
  await owner.unrouteAll({ behavior: "wait" });
  assert.deepEqual(await untitled(), untitledBefore, "an abandoned New Page created a draft");
  report.completed.push(
    "New Page during the editor download, then Home: no draft created once the editor loaded",
  );

  for (const { label, stale, expected } of [
    {
      label: "same build",
      stale: false,
      expected: "The editor didn't load. Reload to try again.",
    },
    {
      label: "older build",
      stale: true,
      expected: "App updated. This tab can't edit until you reload.",
    },
  ]) {
    const older = "d".repeat(12);
    await owner.route(
      (url) => url.pathname === current.path || url.pathname.startsWith("/chunks/"),
      async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname === `/${editorChunk}`) return retired(route);
        if (!stale) return route.fallback();
        // This tab's viewer embeds an older build id than the server's.
        const response = await route.fetch();
        const body = (await response.text()).replaceAll(
          JSON.stringify(buildB),
          JSON.stringify(older),
        );
        // The rewritten body must not be revalidated later under the real ETag.
        const headers = Object.fromEntries(
          Object.entries(response.headers()).filter(([name]) => name !== "etag"),
        );
        await route.fulfill({
          response,
          body,
          headers: { ...headers, "cache-control": "no-store" },
        });
      },
    );
    await owner.goto(`${origin}/p/${pageId}`);
    await expect(banner(owner)).toContainText(expected, { timeout: 30000 });
    await expect(banner(owner)).toHaveAttribute("role", "alert");
    await expect(owner.locator(".account-actions")).toBeVisible();
    await expect(content(owner)).toHaveCount(0);
    await owner.screenshot({
      path: `${output}/editor-unavailable-${stale ? "stale" : "same"}.png`,
    });
    await owner.unrouteAll({ behavior: "wait" });
    await reloadFromBanner(owner);
    await paragraph(owner, finalText, { timeout: 30000 });
    await expect(banner(owner)).toHaveCount(0);
    report.completed.push(
      `Editor chunk retired under a tab (${label}): shell rendered, banner asked for a reload, reload opened the Page`,
    );
  }

  // The Mermaid renderer is a hashed file too, imported only when a diagram
  // shows. A deploy retires it like a chunk, and the failed import asks
  // /health for the build so a stale tab sees the banner.
  const diagram = await tool(owner, "create_page", {
    title: `Diagram fixture ${Date.now()}`,
    markdown: "```mermaid\ngraph TD; A-->B\n```",
    nonce: crypto.randomUUID(),
  });
  assert.equal(diagram.status, 200, JSON.stringify(diagram.body));
  diagramId = diagram.body.page_id;
  let buildChecks = 0;
  const countBuildChecks = (request) => {
    if (new URL(request.url()).pathname === "/health") buildChecks++;
  };
  await owner.route((url) => /^\/mermaid-[A-Z2-7]{8}\.js$/.test(url.pathname), retired);
  await owner.goto(`${origin}/p/${diagramId}`);
  owner.on("request", countBuildChecks);
  await expect(owner.locator(".wordgard-diagram > p[role=status]")).toHaveText(
    "Diagram unavailable.",
    { timeout: 30000 },
  );
  await expect.poll(() => buildChecks, { timeout: 15000 }).toBeGreaterThan(0);
  owner.off("request", countBuildChecks);
  await owner.unrouteAll({ behavior: "wait" });
  report.completed.push("Mermaid renderer retired under a tab: the failed import checked /health");
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.message;
  if (owner) {
    report.owner = await owner
      .locator("body")
      .innerText()
      .catch(() => null);
    await owner.screenshot({ path: `${output}/failure-owner.png` }).catch(() => {});
  }
  throw error;
} finally {
  if (pageId && owner) {
    try {
      await owner.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      let cleaned = true;
      for (const id of [pageId, diagramId].filter(Boolean)) {
        const r = await tool(owner, "read_page", { page_id: id });
        const d = await tool(owner, "delete_page", {
          page_id: id,
          revision: r.body.revision,
          nonce: crypto.randomUUID(),
        });
        cleaned &&= d.status === 200;
      }
      report.cleaned = cleaned;
    } catch (error) {
      report.cleanupError = error.message;
    }
  }
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  await browser.close();
  process.disconnect?.();
}
console.log(JSON.stringify(report, null, 2));
