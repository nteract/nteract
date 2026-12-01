// Body-text search on a real local host, over HTTP with fixture API keys:
// Page hosts push into their readers' Catalog indexes (Durable Object SQL,
// `transactionSync`), and search_pages reads them back through the gateway.
//
// - The owner creates a Page and edits it; search_pages finds the edited
//   word and a title word. The first content change after a quiet window
//   flushes at once, and the search push runs beside that flush, so each
//   check polls to a deadline instead of sleeping.
// - Sharing with a second account makes the Page a `shared` result there;
//   removing that account takes it away. Trash takes it from the owner's
//   results and restore brings it back.
// - Backfill: the harness restarts celld with search off
//   (`PAGES_SEARCH_INDEX=false`), the owner creates two Pages, and the
//   harness restarts it with search on under a new label, `2`. The label change marks every row the owner's index held
//   incomplete, so the first search reports those Pages pending too, beside
//   the two new ones, and arms the Catalog's alarm; the alarm's passes ask
//   every host to sync, and searches find the new Pages once `indexing` is
//   null.
// - The library: a signed-in browser types a body word into the search box
//   and sees the "In the text" section with the word marked; a match opens
//   the Page at its heading. A word that matches nothing shows the empty
//   message with what search covers. Screenshots at 1280 and 390 px wide.
//   With search off, typing asks search_pages once for the tab and the
//   library shows nothing of it.
//
// Run through `local-sharing-e2e.mjs --search`, which starts celld with
// PAGES_SEARCH_INDEX unset, so search is on as by default, and restarts it on
// request.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";

const origin = process.env.PAGES_ORIGIN || "http://localhost:9894";
assert.equal(new URL(origin).hostname, "localhost");
assert.equal(new URL(origin).protocol, "http:");
const keyFile = process.env.PAGES_E2E_KEY_FILE;
assert.ok(keyFile, "Run through local-sharing-e2e.mjs --search for fixture API keys");
const keys = JSON.parse(await readFile(keyFile, "utf8"));
const output = process.env.PAGES_SCREENSHOTS || "/tmp/pages-search";
await mkdir(output, { recursive: true });
const report = { completed: [], errors: [], timings: {} };
const complete = (name) => {
  report.completed.push(name);
  console.log(`[Search E2E] ${name}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** How long a check polls before it fails. */
const DEADLINE_MS = 30_000;
const searchLatencies = [];
const WIDE = { width: 1280, height: 900 };
const NARROW = { width: 390, height: 844 };

function restartCelld(vars) {
  return new Promise((resolve, reject) => {
    const listener = (message) => {
      if (message?.type === "celld-restarted") resolve();
      else if (message?.type === "celld-restart-failed") reject(new Error(message.message));
      else return;
      process.off("message", listener);
    };
    process.on("message", listener);
    process.send({ type: "restart-celld", vars });
  });
}

/** One /api/tools call as `who`: `{ status, body }`. */
async function tool(who, operation, args = {}) {
  const started = performance.now();
  const response = await fetch(`${origin}/api/tools`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${keys[who]}`,
      "Content-Type": "application/json",
      "X-Pages-Driver": "Search E2E agent",
    },
    body: JSON.stringify({ operation, arguments: args }),
    signal: AbortSignal.timeout(30000),
  });
  const body = await response.json();
  if (operation === "search_pages" && response.ok)
    searchLatencies.push(performance.now() - started);
  return { status: response.status, body };
}

async function ok(who, operation, args) {
  const answer = await tool(who, operation, args);
  assert.equal(answer.status, 200, `${operation}: ${JSON.stringify(answer.body)}`);
  return answer.body;
}

const search = (who, query) => ok(who, "search_pages", { query });

/** Search as `who` until `test(answer)` holds; returns the answer and how
 * long that took, in ms. */
async function until(label, who, query, test) {
  const started = Date.now();
  for (let answer; ; ) {
    answer = await search(who, query);
    if (test(answer)) return { answer, ms: Date.now() - started };
    if (Date.now() - started >= DEADLINE_MS)
      throw Error(`${label}: never held within ${DEADLINE_MS} ms: ${JSON.stringify(answer)}`);
    await sleep(200);
  }
}
const has = (pageId) => (answer) => answer.results.some((result) => result.page_id === pageId);
const lacks = (pageId) => (answer) => !has(pageId)(answer);

async function create(title, markdown) {
  return (await ok("owner", "create_page", { title, markdown, nonce: crypto.randomUUID() }))
    .page_id;
}

let revision = 0;
async function setRole(pageId, principal, role) {
  const answer = await ok("owner", "manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal,
    role,
    expected_revision: revision,
    nonce: crypto.randomUUID(),
  });
  revision = answer.access?.revision ?? answer.revision ?? revision + 1;
}

/** A browser signed in as `email` through the local OIDC flow, on the
 * library. Every search_pages request it sends is counted. */
async function signIn(browser, email) {
  const context = await browser.newContext({ viewport: WIDE });
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(error.message));
  const searched = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/tools") && request.postData()?.includes('"search_pages"'))
      searched.push(JSON.parse(request.postData()).arguments);
  });
  const begin = await context.request.get(`${origin}/api/auth/login`, { maxRedirects: 0 });
  assert.equal(begin.status(), 302);
  const authorize = new URL(begin.headers().location);
  authorize.searchParams.set("login_hint", email);
  await page.goto(authorize.href, { waitUntil: "domcontentloaded", timeout: 60000 });
  await expect(page.getByRole("button", { name: /, switch page$/ })).toBeVisible({
    timeout: 60000,
  });
  return { page, searched };
}

/** One /api/tools call with the browser's session. */
const browserTool = (page, operation, args = {}) =>
  page.evaluate(
    async ({ operation, args }) => {
      const response = await fetch("/api/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation, arguments: args }),
      });
      return { status: response.status, body: await response.json() };
    },
    { operation, args },
  );

/** Type `query` into the library's search box, from an empty box. */
async function typeSearch(page, query) {
  const box = page.getByRole("searchbox", { name: "Search Pages" });
  await box.fill("");
  await box.pressSequentially(query, { delay: 20 });
}

/** The library at `viewport`, with no horizontal scroll, saved as `name`. */
async function shoot(page, viewport, name) {
  await page.setViewportSize(viewport);
  await page.waitForTimeout(300);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(overflow <= 0, `${name}: the page scrolls sideways by ${overflow}px`);
  await page.screenshot({ path: path.join(output, name), fullPage: false });
}

const browser = await chromium.launch({ headless: true });
try {
  const pageId = await create(
    `Quarterly zephyr review ${Date.now()}`,
    "Opening notes.\n\n## Field notes\n\nThe heron nested by the reservoir.",
  );
  const created = await until("the created body", "owner", "heron", has(pageId));
  report.timings.create_to_searchable_ms = created.ms;
  complete("with PAGES_SEARCH_INDEX unset, a created Page is found by a body word");

  const read = await ok("owner", "read_page", { page_id: pageId, comments: "none" });
  const edited = Date.now();
  await ok("owner", "edit_page", {
    page_id: pageId,
    revision: read.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "insert_markdown", markdown: "A kingfisher dove twice." }],
  });
  const { answer: found, ms } = await until("the edited body", "owner", "kingfisher", has(pageId));
  report.timings.edit_to_searchable_ms = Date.now() - edited;
  report.timings.edit_poll_ms = ms;
  const hit = found.results.find((result) => result.page_id === pageId);
  assert.equal(hit.source, "owned");
  const section = hit.sections.find((candidate) =>
    candidate.snippet.text.toLowerCase().includes("kingfisher"),
  );
  assert.ok(section, JSON.stringify(hit));
  assert.ok(
    section.snippet.marks.some(
      ([from, to]) => section.snippet.text.slice(from, to).toLowerCase() === "kingfisher",
    ),
    JSON.stringify(section.snippet),
  );
  assert.equal(section.heading, "Field notes");
  assert.equal(found.indexing, null);
  complete("an edited word is found, with its heading and a marked snippet");
  await until("the title word", "owner", "zephyr", has(pageId));
  complete("a title word is found");

  // The second account's principal, from its own (empty) search.
  const viewer = (await search("viewer", "kingfisher")).principal;
  assert.ok(viewer, "search_pages names the caller's principal");
  await setRole(pageId, viewer, "viewer");
  const shared = await until("the shared Page", "viewer", "heron", has(pageId));
  assert.equal(shared.answer.results.find((result) => result.page_id === pageId).source, "shared");
  report.timings.share_to_searchable_ms = shared.ms;
  complete("a viewer finds a Page shared with them");
  await setRole(pageId, viewer, null);
  await until("the revoked Page", "viewer", "heron", lacks(pageId));
  complete("a revoked viewer no longer finds the Page");

  await ok("owner", "delete_page", { page_id: pageId, nonce: crypto.randomUUID() });
  await until("the trashed Page", "owner", "kingfisher", lacks(pageId));
  complete("a Page in Trash is not found");
  await ok("owner", "restore_page", { page_id: pageId, nonce: crypto.randomUUID() });
  const back = await until("the restored Page", "owner", "kingfisher", has(pageId));
  report.timings.restore_to_searchable_ms = back.ms;
  complete("a restored Page is found again");

  // The library, in a signed-in browser.
  const reader = await signIn(browser, "alice@localhost");
  const survey = await browserTool(reader.page, "create_page", {
    title: `Survey log ${Date.now()}`,
    markdown: [
      "Notes from the spring count.",
      "## Shoreline",
      "### Wading birds",
      "A sandpiper probed the mud at low tide, then a second sandpiper joined it.",
    ].join("\n\n"),
    nonce: crypto.randomUUID(),
  });
  assert.equal(survey.status, 200, JSON.stringify(survey.body));
  const surveyId = survey.body.page_id;
  // A Page the owner shares with the reader and edits, so it has a content
  // time: a shared match with its chip and time.
  const readerPrincipal = (await browserTool(reader.page, "search_pages", { query: "sandpiper" }))
    .body.principal;
  assert.notEqual(readerPrincipal, (await search("owner", "sandpiper")).principal);
  const estuaryId = await create(
    `Estuary notes ${Date.now()}`,
    "## Mudflats\n\nA sandpiper fed beside the channel.",
  );
  await ok("owner", "manage_page_access", {
    page_id: estuaryId,
    action: "set_role",
    principal: readerPrincipal,
    role: "viewer",
    expected_revision: 0,
    nonce: crypto.randomUUID(),
  });
  const estuary = await ok("owner", "read_page", { page_id: estuaryId, comments: "none" });
  await ok("owner", "edit_page", {
    page_id: estuaryId,
    revision: estuary.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "insert_markdown", markdown: "Two more came in at dusk." }],
  });
  let match;
  for (let started = Date.now(), found; ; await sleep(200)) {
    found = await browserTool(reader.page, "search_pages", { query: "sandpiper" });
    match = found.body.results?.find((result) => result.page_id === surveyId);
    const shared = found.body.results?.find((result) => result.page_id === estuaryId);
    if (match && shared?.source === "shared" && shared.content_updated_at) break;
    if (Date.now() - started >= DEADLINE_MS)
      throw Error(`the reader's Pages never became searchable: ${JSON.stringify(found.body)}`);
  }
  const anchor = match.sections[0].anchor;
  assert.ok(anchor, JSON.stringify(match));
  await reader.page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  await typeSearch(reader.page, "sandpiper");
  const textSection = reader.page.getByRole("region", { name: "In the text" });
  await expect(textSection).toBeVisible({ timeout: 15000 });
  await expect(textSection.locator("mark").first()).toHaveText(/sandpiper/i);
  await expect(textSection.getByText("Shared with you")).toBeVisible();
  const surveyHit = textSection.locator(".library-text-result", { hasText: "Survey log" });
  await expect(surveyHit.locator(".library-text-trail")).toHaveText("Shoreline › Wading birds");
  await shoot(reader.page, WIDE, "search-results-1280.png");
  await shoot(reader.page, NARROW, "search-results-390.png");
  await reader.page.setViewportSize(WIDE);
  complete("the library shows matches in Page text with the word marked");

  await surveyHit.locator(".library-text-match").click();
  await reader.page.waitForURL((url) => url.pathname.startsWith(`/p/${surveyId}`), {
    timeout: 15000,
  });
  assert.equal(new URL(reader.page.url()).hash, `#${encodeURIComponent(anchor)}`);
  const heading = reader.page.getByRole("heading", { name: "Wading birds" });
  await expect(heading).toBeInViewport({ timeout: 30000 });
  complete("a match opens the Page at its heading");

  await reader.page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  await typeSearch(reader.page, "qzxwvy");
  await expect(reader.page.getByText("No Pages match “qzxwvy”.")).toBeVisible({ timeout: 15000 });
  await expect(
    reader.page.getByText(
      "Search covers titles, and text in Pages you own or that are shared with you directly.",
    ),
  ).toBeVisible();
  await expect(textSection).toHaveCount(0);
  await shoot(reader.page, WIDE, "search-empty-1280.png");
  await shoot(reader.page, NARROW, "search-empty-390.png");
  await reader.page.setViewportSize(WIDE);
  complete("a search with no match says what search covers");

  // Backfill: Pages made while search is off.
  await restartCelld({ PAGES_SEARCH_INDEX: "false" });
  const off = await tool("owner", "search_pages", { query: "osprey" });
  assert.equal(off.status, 404, JSON.stringify(off.body));
  assert.equal(off.body.code, "search_unavailable");
  const unindexed = [
    await create(`Alpha ledger ${Date.now()}`, "The osprey circles the bay."),
    await create(`Beta ledger ${Date.now()}`, "The osprey dives at noon."),
  ];
  complete("with search set to false, search_pages is unavailable and Pages are created unindexed");

  // The same browser, after a reload, on a deployment without body search.
  await reader.page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  await expect(reader.page.getByRole("button", { name: /, switch page$/ })).toBeVisible({
    timeout: 60000,
  });
  const before = reader.searched.length;
  await typeSearch(reader.page, "sandpiper");
  await expect(reader.page.getByRole("link", { name: /^Survey log/ })).toHaveCount(0);
  await expect(reader.page.getByText("No Pages match “sandpiper”.")).toBeVisible({
    timeout: 15000,
  });
  await typeSearch(reader.page, "qzxwvy");
  await expect(reader.page.getByText("No Pages match “qzxwvy”.")).toBeVisible({ timeout: 15000 });
  await reader.page.waitForTimeout(1000);
  assert.equal(reader.searched.length - before, 1, JSON.stringify(reader.searched.slice(before)));
  await expect(reader.page.getByRole("region", { name: "In the text" })).toHaveCount(0);
  await expect(reader.page.getByText(/^Search covers titles/)).toHaveCount(0);
  await reader.page.screenshot({ path: path.join(output, "search-gate-off-1280.png") });
  complete("with search set to false, the library asks search_pages once and shows nothing of it");
  // Back on under a new label: every Page the owner's index already held is
  // asked again, beside the two it never had.
  await restartCelld({ PAGES_SEARCH_INDEX: "2" });
  const first = await search("owner", "osprey");
  assert.ok(first.indexing?.pending > unindexed.length, JSON.stringify(first));
  const started = Date.now();
  const backfilled = await until(
    "the backfill",
    "owner",
    "osprey",
    (answer) => answer.indexing === null && unindexed.every((id) => has(id)(answer)),
  );
  report.timings.backfill_ms = Date.now() - started;
  assert.deepEqual(
    backfilled.answer.results.map((result) => result.page_id).sort(),
    [...unindexed].sort(),
  );
  complete("after a restart under a new label, the Catalog's alarm backfills the index");
  // The Page from before still answers, from the index it reached earlier.
  assert.ok(has(pageId)(await search("owner", "kingfisher")));
  complete("Pages indexed before the restart are still found");
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.errors.push(error.message);
  throw error;
} finally {
  await browser.close();
  const sorted = [...searchLatencies].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  if (sorted.length)
    report.timings.search_ms = {
      count: sorted.length,
      p50: Math.round(at(0.5)),
      p95: Math.round(at(0.95)),
      max: Math.round(sorted.at(-1)),
    };
  console.log(`[Search E2E] timings ${JSON.stringify(report.timings)}`);
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
}
