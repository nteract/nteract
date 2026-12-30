// Live tables in real browsers: two people and an agent on one table. Real
// local OIDC, two browser contexts; all documents are disposable local
// fixtures.
import { smokeOutput, localSmokeOrigin, launchSmokeBrowser, signIn } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { purgeTrashedFixture } from "./purge-fixture.mjs";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN || "http://localhost:9895");
const output = await smokeOutput("/tmp/pages-live-tables-browser");
const browser = await launchSmokeBrowser();
const errors = [];
const report = { origin, completed: [], errors, fixtures: [] };
let stage = "boot",
  a,
  b;

const grid = (page) => page.locator(".live-table");
const row = (page, id) => grid(page).locator(`tr[data-row="${id}"]`);
const cell = (page, id, column) => row(page, id).locator(`td[data-column="${column}"]`);
const editor = (page) => grid(page).locator("textarea");
// End moves no caret on macOS.
const caretToEnd = (page) =>
  editor(page).evaluate((one) => one.setSelectionRange(one.value.length, one.value.length));
const menu = (page) => page.locator(".live-table-menu");
const saved = (page) =>
  expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible({ timeout: 20000 });
const rowIds = (page) =>
  grid(page)
    .locator("tbody tr")
    .evaluateAll((rows) => rows.map((one) => one.dataset.row));

function checkpoint() {
  report.completed.push(stage);
  console.log("PASS " + stage);
}
async function call(page, operation, args) {
  return page.evaluate(
    async ({ operation, args }) => {
      const response = await fetch("/api/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Pages-Driver": "Live table fixture" },
        body: JSON.stringify({ operation, arguments: args }),
      });
      const body = await response.json();
      if (!response.ok) throw Error(JSON.stringify(body));
      return body;
    },
    { operation, args },
  );
}
const COLUMNS = [
  { id: "title", name: "Title" },
  { id: "status", name: "Status", type: "tag" },
  { id: "score", name: "Score", type: "number" },
  { id: "read", name: "Read", type: "checkbox" },
  { id: "link", name: "Link", type: "url" },
];
const ROWS = [
  ["p1", "Sparse attention at scale", "new", 3, false, "https://arxiv.org/abs/2612.40749"],
  ["p2", "Small models, long contexts", "reading", 5, true, "https://arxiv.org/abs/2612.40111"],
  ["p3", "Evaluating agents on edits", "new, evals", 4, false, "https://example.org/agents"],
].map(([id, title, status, score, read, link]) => ({ id, title, status, score, read, link }));

const write = (page_id, args) =>
  call(a, "write_table", { page_id, table_id: "papers", nonce: crypto.randomUUID(), ...args });
const stored = async (page_id, id) =>
  (await call(a, "query_table", { page_id, table_id: "papers", filter: { id } })).rows[0];

/** A Page with table `papers` placed on it, open in both browsers. */
async function create(title, rows = ROWS) {
  const { page_id } = await call(a, "create_page", {
    title,
    markdown: "Papers we are reading.\n\nNotes after the table.",
    nonce: crypto.randomUUID(),
  });
  report.fixtures.push(page_id);
  for (let at = 0; at < Math.max(1, rows.length); at += 500)
    await write(page_id, {
      ...(at === 0 && { title: "Papers", columns: COLUMNS }),
      rows: rows.slice(at, at + 500),
    });
  const read = await call(a, "read_page", { page_id, outline: "nodes" });
  await call(a, "edit_page", {
    page_id,
    revision: read.revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "insert_node",
        type: "live-table",
        attrs: { table_id: "papers" },
        after_node_id: read.outline.entries[0].node_id,
      },
    ],
  });
  for (const page of [a, b]) {
    await page.goto(origin + "/p/" + page_id);
    await expect(
      row(page, rows[0]?.id ?? "none")
        .or(grid(page))
        .first(),
    ).toBeVisible();
    await saved(page);
  }
  return page_id;
}

try {
  const contexts = await Promise.all([
    browser.newContext({ viewport: { width: 1280, height: 900 } }),
    browser.newContext({ viewport: { width: 1280, height: 900 } }),
  ]);
  await contexts[0].grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  [a, b] = await Promise.all(contexts.map((context) => context.newPage()));
  for (const page of [a, b]) {
    page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
    await page.addInitScript(() => {
      const events = (globalThis.gridEvents = []);
      for (const type of ["click", "keydown", "input", "focusin", "focusout"])
        document.addEventListener(
          type,
          (event) => {
            const cell = event.target.closest?.("td[data-column]");
            events.push(
              [type, event.key, cell?.dataset.column ?? event.target.tagName, event.target.value]
                .filter((part) => part !== undefined)
                .join(" "),
            );
          },
          true,
        );
    });
    await page.goto(origin + "/api/auth/login");
    await expect(page.locator(".account-actions")).toBeVisible();
  }

  stage = "a click opens a cell where it landed, and typing saves without leaving it";
  const page_id = await create("Live table");
  await cell(a, "p1", "title").click();
  await expect(editor(a)).toBeFocused();
  await caretToEnd(a);
  await a.keyboard.type(", revisited");
  await expect(cell(b, "p1", "title")).toHaveText("Sparse attention at scale, revisited");
  await expect(editor(a)).toBeFocused();
  await saved(a);
  assert.equal((await stored(page_id, "p1")).title, "Sparse attention at scale, revisited");
  await a.screenshot({ path: output + "/editing.png" });
  checkpoint();

  stage = "Escape puts the cell back, and a second Escape selects the table";
  await a.keyboard.press("Escape");
  await expect(cell(b, "p1", "title")).toHaveText("Sparse attention at scale");
  await expect(cell(a, "p1", "title")).toBeFocused();
  await a.keyboard.press("Escape");
  await expect(a.locator(".wg-selected-node .live-table, .live-table")).toBeVisible();
  await expect(
    a.locator(".wordgard-live-table-node.wg-selected-node, .wg-selected-node"),
  ).toHaveCount(1);
  await a.keyboard.press("Enter");
  await expect(grid(a).locator("td[data-column]:focus")).toHaveCount(1);
  checkpoint();

  stage = "two people and an agent write one row at once, and every cell stays";
  await Promise.all([
    (async () => {
      await cell(a, "p2", "title").click();
      await a.keyboard.press("ControlOrMeta+A");
      await a.keyboard.type("Mine");
      await a.keyboard.press("Enter");
    })(),
    (async () => {
      await cell(b, "p2", "score").click();
      await b.keyboard.press("ControlOrMeta+A");
      await b.keyboard.type("8.5");
      await b.keyboard.press("Tab");
    })(),
    write(page_id, { rows: [{ id: "p2", status: "done" }] }),
  ]);
  for (const page of [a, b]) {
    await expect(cell(page, "p2", "title")).toHaveText("Mine");
    await expect(cell(page, "p2", "score")).toHaveText("8.5");
    await expect(cell(page, "p2", "status")).toHaveText("done");
  }
  await a.keyboard.press("Escape");
  checkpoint();

  stage = "the same race on a tab's first click, ten times over";
  for (let round = 1; round <= 10; round++) {
    await b.reload();
    await expect(cell(b, "p1", "score")).toBeVisible();
    await Promise.all([
      (async () => {
        await cell(a, "p1", "title").click();
        await a.keyboard.press("ControlOrMeta+A");
        await a.keyboard.type(`Title ${round}`);
        await a.keyboard.press("Enter");
      })(),
      (async () => {
        await cell(b, "p1", "score").click();
        await b.keyboard.press("ControlOrMeta+A");
        await b.keyboard.type(String(round + 100));
        await b.keyboard.press("Tab");
      })(),
      write(page_id, { rows: [{ id: "p1", status: `round ${round}` }] }),
    ]);
    for (const page of [b, a]) {
      await expect(cell(page, "p1", "score")).toHaveText(String(round + 100));
      await expect(cell(page, "p1", "title")).toHaveText(`Title ${round}`);
      await expect(cell(page, "p1", "status")).toHaveText(`round ${round}`);
    }
  }
  await a.keyboard.press("Escape");
  await write(page_id, { rows: [{ id: "p1", title: "Raced", status: "new", score: 3 }] });
  await expect(cell(b, "p1", "title")).toHaveText("Raced");
  checkpoint();

  stage = "an agent's row and column arrive while a person types, without moving their cell";
  await cell(a, "p3", "title").click();
  await caretToEnd(a);
  await a.keyboard.type(" and");
  await write(page_id, {
    columns: [{ id: "venue", name: "Venue" }],
    rows: [{ id: "p4", title: "From the agent", venue: "NeurIPS" }],
  });
  await expect(cell(a, "p4", "venue")).toHaveText("NeurIPS");
  await expect(editor(a)).toBeFocused();
  await a.keyboard.type(" rows");
  await a.keyboard.press("Enter");
  await expect(cell(b, "p3", "title")).toHaveText("Evaluating agents on edits and rows");
  await a.keyboard.press("Escape");
  checkpoint();

  stage = "a checkbox, a mistyped number and a link";
  await cell(a, "p1", "read").locator("input").click();
  await expect(cell(b, "p1", "read").locator("input")).toBeChecked();
  await cell(a, "p1", "score").click();
  await a.keyboard.press("ControlOrMeta+A");
  await a.keyboard.type("about 5");
  await a.keyboard.press("Enter");
  await expect(cell(b, "p1", "score")).toHaveText("about 5");
  await expect(cell(b, "p1", "score")).toHaveAttribute("title", "Not a number");
  await expect(cell(a, "p1", "link").locator("a")).toHaveAttribute(
    "href",
    "https://arxiv.org/abs/2612.40749",
  );
  await a.keyboard.press("Escape");
  checkpoint();

  stage = "undo takes back this person's edits and leaves the other's";
  await cell(a, "p1", "status").click();
  await a.keyboard.press("ControlOrMeta+A");
  await a.keyboard.type("mine");
  await a.keyboard.press("Enter");
  await a.keyboard.press("Escape");
  await expect(cell(b, "p1", "status")).toHaveText("mine");
  await write(page_id, { rows: [{ id: "p1", title: "Agent title" }] });
  await expect(cell(a, "p1", "title")).toHaveText("Agent title");
  await a.keyboard.press("ControlOrMeta+Z");
  await expect(cell(b, "p1", "status")).toHaveText("new");
  await a.keyboard.press("ControlOrMeta+Z");
  await expect(cell(b, "p1", "score")).toHaveText("3");
  await expect(cell(b, "p1", "title")).toHaveText("Agent title");
  await a.keyboard.press("ControlOrMeta+Shift+Z");
  await expect(cell(b, "p1", "score")).toHaveText("about 5");
  await a.keyboard.press("ControlOrMeta+Z");
  checkpoint();

  stage = "Tab past the last cell adds a row, and a spreadsheet paste fills rows";
  const before = (await rowIds(a)).length;
  await cell(a, "p4", "venue").click();
  await a.keyboard.press("Tab");
  await expect(grid(a).locator("tbody tr")).toHaveCount(before + 1);
  await expect(editor(a)).toBeFocused();
  await a.keyboard.type("Typed");
  await a.keyboard.press("Escape");
  await a.keyboard.press("Escape");
  await grid(a).getByRole("button", { name: "New row" }).click();
  await a.evaluate(() => navigator.clipboard.writeText("Pasted one\tnew\t1\nPasted two\told\t2\n"));
  await a.keyboard.press("ControlOrMeta+V");
  await expect(grid(b).locator("tbody tr")).toHaveCount(before + 3);
  await expect(grid(b).locator("tbody tr").last().locator("td[data-column]").first()).toHaveText(
    "Pasted two",
  );
  checkpoint();

  stage = "column and row menus rename, retype, insert and delete";
  await grid(a).locator('th[data-column="venue"] button').click();
  await expect(menu(a)).toBeVisible();
  await a.screenshot({ path: output + "/column-menu.png" });
  await menu(a).getByLabel("Column name").fill("Where");
  await menu(a).getByLabel("Column name").press("Enter");
  await expect(grid(b).locator('th[data-column="venue"]')).toHaveText("Where");
  await grid(a).locator('th[data-column="venue"] button').click();
  await menu(a).getByRole("button", { name: "Delete column" }).click();
  await expect(grid(b).locator('th[data-column="venue"]')).toHaveCount(0);
  await row(a, "p1").hover();
  await row(a, "p1").getByRole("button", { name: "Row 1 options" }).click();
  await menu(a).getByRole("button", { name: "Delete row" }).click();
  await expect(row(b, "p1")).toHaveCount(0);
  await a.getByRole("button", { name: "Papers options" }).click();
  await menu(a).getByLabel("Table name").fill("Reading list");
  await menu(a).getByLabel("Table name").press("Enter");
  await expect(b.locator(".wordgard-live-table .wordgard-dataframe-title")).toHaveText(
    "Reading list",
  );
  checkpoint();

  stage = "an edit made offline is not called saved, and lands on reconnect";
  await contexts[0].setOffline(true);
  await cell(a, "p2", "title").click();
  await a.keyboard.press("ControlOrMeta+A");
  await a.keyboard.type("Offline edit");
  await a.keyboard.press("Enter");
  await expect(cell(a, "p2", "title")).toHaveText("Offline edit");
  await a.waitForTimeout(1500);
  await expect(a.getByRole("status").filter({ hasText: /^Saved$/ })).toHaveCount(0);
  await expect(cell(b, "p2", "title")).toHaveText("Mine");
  await contexts[0].setOffline(false);
  await expect(cell(b, "p2", "title")).toHaveText("Offline edit", { timeout: 30000 });
  await saved(a);
  checkpoint();

  stage = "an edit left in a closed tab is sent when the Page opens again";
  await contexts[0].setOffline(true);
  await cell(a, "p2", "status").click();
  await a.keyboard.press("ControlOrMeta+A");
  await a.keyboard.type("left behind");
  await a.keyboard.press("Enter");
  await expect(cell(a, "p2", "status")).toHaveText("left behind");
  await a.waitForTimeout(1200);
  await a.close();
  await contexts[0].setOffline(false);
  a = await contexts[0].newPage();
  a.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  await a.goto(origin + "/p/" + page_id);
  await expect(cell(b, "p2", "status")).toHaveText("left behind", { timeout: 20000 });
  await expect(cell(a, "p2", "status")).toHaveText("left behind");
  await saved(a);
  checkpoint();

  stage = "sort and search are this reader's own, and reload keeps the data";
  await grid(a).locator('th[data-column="score"] button').click();
  await menu(a).getByRole("button", { name: "Sort descending" }).click();
  await expect.poll(async () => (await rowIds(a))[0]).toBe("p2");
  await b.reload();
  await expect(cell(b, "p2", "title")).toHaveText("Offline edit");
  assert.notEqual((await rowIds(b)).at(-1), undefined);
  checkpoint();

  stage = "a large table draws a page at a time and finds a row by search";
  const many = Array.from({ length: 1700 }, (_, n) => ({
    id: `row-${n}`,
    title: `Item ${n} ${"lorem ipsum ".repeat(n % 7)}`,
    status: ["new", "read", "done"][n % 3],
    score: n,
    link: `https://example.org/${n}`,
  }));
  const started = Date.now();
  await create("Large live table", many);
  report.largeOpenMs = Date.now() - started;
  await expect(grid(a).locator("tbody tr")).toHaveCount(100);
  await expect(grid(a).locator(".live-table-count")).toHaveText("1,700 rows");
  await grid(a).getByRole("button", { name: "Show 100 more" }).click();
  await expect(grid(a).locator("tbody tr")).toHaveCount(200);
  await a.getByRole("button", { name: "Search Papers" }).click();
  await a.getByRole("searchbox", { name: "Search Papers" }).fill("row-1699");
  await expect(grid(a).locator("tbody tr")).toHaveCount(1);
  await expect(cell(a, "row-1699", "score")).toHaveText("1,699");
  await a.screenshot({ path: output + "/large.png" });
  await a.getByRole("button", { name: "Close search" }).click();
  const typing = await (async () => {
    await cell(a, "row-1", "title").click();
    const from = Date.now();
    await a.keyboard.type("the quick brown fox jumps");
    return (Date.now() - from) / 25;
  })();
  report.typingMsPerKey = typing;
  checkpoint();

  stage = "a paste too large for one change lands whole, and one undo takes it back";
  const pasteId = await create("Live table paste");
  await a.evaluate(() => {
    const noise = () => crypto.randomUUID().repeat(4);
    return navigator.clipboard.writeText(
      Array.from({ length: 2500 }, (_, n) => `Pasted ${n}\t${noise()}\t${n}\t\t${noise()}`).join(
        "\n",
      ),
    );
  });
  await grid(a).getByRole("button", { name: "New row" }).click();
  await a.keyboard.press("ControlOrMeta+V");
  await expect(a.locator(".live-table-count")).toHaveText("2,503 rows", { timeout: 20000 });
  await saved(a);
  await expect(b.locator(".live-table-count")).toHaveText("2,503 rows", { timeout: 20000 });
  assert.equal(
    (await call(a, "query_table", { page_id: pasteId, table_id: "papers", limit: 1 })).total_rows,
    2503,
  );
  await a.keyboard.press("ControlOrMeta+Z");
  await expect(b.locator(".live-table-count")).toHaveText("4 rows", { timeout: 20000 });
  await saved(a);
  checkpoint();

  stage = "a person inserts a live table from the Insert menu and fills it in";
  for (const page of [a, b]) {
    await page.goto(origin + "/p/" + page_id);
    await expect(grid(page)).toBeVisible();
  }
  await a.getByText("Notes after the table.").click();
  await a.keyboard.press("Alt+F10");
  await a.getByRole("button", { name: "Insert", exact: true }).click();
  await a.getByRole("menuitem", { name: "Insert live table", exact: true }).click();
  await expect(a.locator(".live-table")).toHaveCount(2);
  const made = a.locator(".live-table").last();
  await made.locator("td[data-column]").first().click();
  await a.keyboard.type("First");
  await a.keyboard.press("Tab");
  await a.keyboard.type("todo");
  await a.keyboard.press("Enter");
  await expect(b.locator(".live-table").last().locator("td[data-column]").first()).toHaveText(
    "First",
  );
  await saved(a);
  checkpoint();

  stage = "Escape leaves a value someone else wrote while the cell was open";
  await cell(a, "p3", "score").click();
  await a.keyboard.press("ControlOrMeta+A");
  await a.keyboard.type("77");
  await write(page_id, { rows: [{ id: "p3", score: 12, title: "Written meanwhile" }] });
  await expect(cell(a, "p3", "title")).toHaveText("Written meanwhile");
  await a.keyboard.press("Escape");
  await expect(cell(a, "p3", "score")).toHaveText("12");
  await saved(a);
  assert.equal((await stored(page_id, "p3")).score, 12);
  await a.keyboard.press("Escape");
  checkpoint();

  stage = "a row deleted under an open cell says what was typed";
  await cell(a, "p3", "title").click();
  await caretToEnd(a);
  await write(page_id, { rows: [{ id: "p9", title: "Short lived" }] });
  await cell(a, "p9", "score").click();
  await a.keyboard.type("42");
  await write(page_id, { delete_rows: ["p9"] });
  await expect(a.locator(".live-table-problem").first()).toContainText("You had typed: 42");
  await cell(a, "p3", "title").click();
  await a.keyboard.press("Escape");
  checkpoint();

  stage = "at the table limit, a blank table left by an undone insert is used again";
  const full = await create("Live table limit");
  for (let n = 0; n < 8; n++)
    await call(a, "write_table", {
      page_id: full,
      table_id: `kept-${n}`,
      nonce: crypto.randomUUID(),
      columns: [{ id: "name", name: "Name" }],
      rows: [{ id: "r", name: "Kept" }],
    });
  const insertTable = async () => {
    await a.getByText("Notes after the table.").click();
    await a.keyboard.press("Alt+F10");
    await a.getByRole("button", { name: "Insert", exact: true }).click();
    await a.getByRole("menuitem", { name: "Insert live table", exact: true }).click();
  };
  const tableIds = async () =>
    (await call(a, "query_table", { page_id: full })).tables.map(({ table_id }) => table_id);
  await insertTable();
  await expect(a.locator(".live-table")).toHaveCount(2);
  const ids = await tableIds();
  assert.equal(ids.length, 10);
  await a.getByText("Notes after the table.").click();
  await a.keyboard.press("ControlOrMeta+Z");
  await expect(a.locator(".live-table")).toHaveCount(1);
  await insertTable();
  await expect(a.locator(".live-table")).toHaveCount(2);
  assert.deepEqual(await tableIds(), ids);
  await insertTable();
  await expect(a.getByText("still counts")).toBeVisible();
  await saved(a);
  await a.goto(origin + "/p/" + page_id);
  await expect(grid(a).first()).toBeVisible();
  checkpoint();

  stage = "Widen gives the table the room beside the text, and a reload keeps it";
  await a.setViewportSize({ width: 1600, height: 900 });
  const widths = () =>
    a.evaluate(() => {
      const width = (selector) => document.querySelector(selector).getBoundingClientRect().width;
      return { table: width(".live-table-scroll"), text: width("wg-content > p") };
    });
  const fit = await widths();
  assert.equal(fit.table, fit.text);
  await a.getByRole("button", { name: "Widen table" }).first().click();
  const wide = await widths();
  assert.ok(wide.table > fit.table + 50, JSON.stringify({ fit, wide }));
  assert.equal(wide.text, fit.text);
  await a.reload();
  await expect(grid(a).first()).toBeVisible();
  await expect.poll(async () => (await widths()).table).toBe(wide.table);
  await a.getByRole("button", { name: "Fit table to page width" }).first().click();
  assert.deepEqual(await widths(), fit);
  checkpoint();

  stage = "a table opens on its own over the window, and Back returns to the Page";
  const view = (page) => page.locator(".live-table-view");
  const inView = (page, id, column) =>
    view(page).locator(`tr[data-row="${id}"] td[data-column="${column}"]`);
  const linked = await create("Linked tables");
  await a.setViewportSize({ width: 1600, height: 900 });
  await a.locator(".wordgard-live-table").hover();
  await a.getByRole("button", { name: "Open table", exact: true }).click();
  await expect(view(a)).toBeVisible();
  assert.equal(new URL(a.url()).searchParams.get("table"), "papers");
  assert.ok(
    (await view(a).locator(".live-table-scroll").boundingBox()).width > 1500,
    "the table fills the window",
  );
  await inView(a, "p1", "title").click();
  await a.keyboard.press("ControlOrMeta+A");
  await a.keyboard.type("Edited on its own");
  await a.keyboard.press("Enter");
  await expect(cell(b, "p1", "title")).toHaveText("Edited on its own");
  // An open cell is written when the view closes.
  await inView(a, "p2", "title").click();
  await a.keyboard.press("ControlOrMeta+A");
  await a.keyboard.type("Left open");
  await a.goBack();
  await expect(view(a)).toHaveCount(0);
  assert.equal(new URL(a.url()).search, "");
  await expect(cell(b, "p2", "title")).toHaveText("Left open");
  await a.goForward();
  await expect(view(a)).toBeVisible();
  await a.screenshot({ path: output + "/table-view.png" });
  checkpoint();

  stage = "a copied link opens the table, and closing it stays on the Page";
  await view(a).getByRole("button", { name: "Papers options" }).click();
  await menu(a).getByRole("button", { name: "Copy link to table" }).click();
  const tableUrl = await a.evaluate(() => navigator.clipboard.readText());
  assert.match(tableUrl, new RegExp(`/p/${linked}/Linked-tables\\?table=papers$`));
  await b.goto(tableUrl);
  await expect(inView(b, "p1", "title")).toHaveText("Edited on its own");
  await b.keyboard.press("Tab");
  assert.equal(
    await b.evaluate(() => !!document.activeElement.closest(".live-table-view")),
    true,
    "focus stays in the view",
  );
  await inView(b, "p1", "title").click();
  await b.keyboard.press("Escape");
  await expect(view(b), "the first Escape leaves the cell").toBeVisible();
  await b.keyboard.press("Escape");
  await expect(view(b)).toHaveCount(0);
  assert.equal(b.url(), tableUrl.split("?")[0]);
  await expect(cell(b, "p1", "title")).toBeVisible();
  checkpoint();

  stage = "a link works for a table taken out of the text, and says when there is none";
  await a.goto(origin + "/p/" + linked);
  const placed = await call(a, "read_page", { page_id: linked, outline: "nodes" });
  await write(linked, { table_id: "loose", title: "Loose", columns: COLUMNS, rows: ROWS });
  await b.goto(origin + `/p/${linked}?table=loose`);
  await expect(inView(b, "p1", "title")).toBeVisible();
  await b.goto(origin + `/p/${linked}?table=never`);
  await expect(view(b)).toContainText("This table isn’t on this Page.");
  await view(b).getByRole("button", { name: "Back to Page" }).click();
  await expect(cell(b, "p1", "title")).toBeVisible();
  assert.ok(placed.revision);
  checkpoint();

  stage = "a Page with several editors opens one view, and focus returns to the table";
  await call(a, "edit_page", {
    page_id: linked,
    revision: (await call(a, "read_page", { page_id: linked })).revision,
    nonce: crypto.randomUUID(),
    // Text past the length one editor takes starts another.
    operations: [
      { op: "insert_markdown", markdown: "A long Page. ".repeat(9_000) },
      { op: "insert_node", type: "live-table", attrs: { table_id: "loose" } },
    ],
  });
  await b.goto(tableUrl);
  await expect.poll(() => b.locator("wg-content").count()).toBeGreaterThan(1);
  await expect(inView(b, "p1", "title")).toBeVisible();
  await b.waitForTimeout(500);
  await expect(view(b)).toHaveCount(1);
  await b.keyboard.press("Escape");
  await expect(view(b)).toHaveCount(0);
  await b.locator('.wordgard-live-table[data-table-id="loose"]').scrollIntoViewIfNeeded();
  await b.getByRole("button", { name: "Loose options" }).click();
  await menu(b).getByRole("button", { name: "Open table" }).click();
  await expect(view(b)).toHaveCount(1);
  assert.equal(new URL(b.url()).searchParams.get("table"), "loose");
  await view(b).getByRole("button", { name: "Back to Page" }).click();
  await expect(view(b)).toHaveCount(0);
  assert.equal(
    await b.evaluate(() => document.activeElement.closest("[data-table-id]")?.dataset.tableId),
    "loose",
  );
  checkpoint();

  stage = "a Project lists the tables on its Pages, and each opens";
  const { project_id } = await call(a, "create_project", {
    title: "Reading",
    nonce: crypto.randomUUID(),
  });
  await call(a, "move_page", { page_id: linked, project_id, nonce: crypto.randomUUID() });
  await expect
    .poll(
      async () =>
        (await call(a, "list_pages", { project_id })).pages.find((page) => page.page_id === linked)
          ?.tables,
      { timeout: 30_000 },
    )
    .toEqual([
      { table_id: "papers", title: "Papers" },
      { table_id: "loose", title: "Loose" },
    ]);
  await a.goto(origin + "/project/" + project_id);
  const listedTable = a.getByRole("link", { name: "Papers" }).filter({ visible: true }).first();
  await expect(listedTable).toBeVisible();
  await a.screenshot({ path: output + "/project-tables.png" });
  await listedTable.click();
  await expect(inView(a, "p1", "title")).toHaveText("Edited on its own");
  await a.goBack();
  await expect(view(a)).toHaveCount(0);
  assert.equal(new URL(a.url()).pathname.split("/")[2], project_id);
  // A Project's name leads to its listing, which names them too.
  await a.goto(origin + "/?project=" + project_id);
  const inListing = a.locator(".library-project-tables").getByRole("link", { name: "Papers" });
  await expect(inListing).toBeVisible();
  await a.screenshot({ path: output + "/project-listing-tables.png" });
  await a.emulateMedia({ colorScheme: "dark" });
  await a.setViewportSize({ width: 390, height: 800 });
  await a.screenshot({ path: output + "/project-listing-tables-phone-dark.png" });
  await a.emulateMedia({ colorScheme: "light" });
  await a.setViewportSize({ width: 1280, height: 900 });
  await inListing.click();
  await expect(inView(a, "p1", "title")).toHaveText("Edited on its own");
  await a.goBack();
  await expect(inListing).toBeVisible();
  await a.goto(origin + "/project/" + project_id);
  // On a narrow window the list is under the Project's title.
  await a.setViewportSize({ width: 800, height: 900 });
  await a.getByRole("button", { name: /Pages?, 2 tables/ }).click();
  await a.screenshot({ path: output + "/project-tables-narrow.png" });
  await a.locator(".sub-pages-popover").getByRole("link", { name: "Papers" }).click();
  await expect(inView(a, "p1", "title")).toBeVisible();
  await a.setViewportSize({ width: 1280, height: 900 });
  checkpoint();

  stage = "a table's link gives no more access than its Page";
  const alice = await signIn(browser, origin, "alice@localhost");
  alice.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  const answered = [];
  alice.on("response", async (response) => {
    if (response.url().startsWith(origin)) answered.push(await response.text().catch(() => ""));
  });
  await alice.goto(tableUrl);
  await expect(alice.getByText(/don’t have access|No access/i).first()).toBeVisible();
  await expect(view(alice)).toHaveCount(0);
  assert.equal(
    answered.some((text) => text.includes("Edited on its own")),
    false,
  );
  await call(a, "manage_page_access", {
    page_id: linked,
    expected_revision: (await call(a, "get_page_access", { page_id: linked })).access.revision,
    action: "invite",
    email: "alice@localhost",
    role: "viewer",
    nonce: crypto.randomUUID(),
  });
  await alice.goto(tableUrl);
  await expect(inView(alice, "p1", "title")).toHaveText("Edited on its own");
  await expect(view(alice).getByRole("grid")).toHaveAttribute("aria-readonly", "true");
  await inView(alice, "p1", "title").click();
  await expect(view(alice).locator("textarea")).toHaveCount(0);
  checkpoint();

  stage = "phone width and the dark theme";
  await b.emulateMedia({ colorScheme: "dark" });
  await b.screenshot({ path: output + "/dark.png" });
  await b.setViewportSize({ width: 390, height: 844 });
  await b.screenshot({ path: output + "/phone-dark.png" });
  await b.emulateMedia({ colorScheme: "light" });
  await b.screenshot({ path: output + "/phone.png" });
  assert.equal(
    await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "the Page doesn't scroll sideways",
  );
  checkpoint();

  assert.deepEqual(errors, [], "no page errors");
  console.log(JSON.stringify({ ...report, errors: undefined, fixtures: undefined }));
} catch (error) {
  report.failure = error.stack ?? String(error);
  for (const [name, page] of [
    ["a", a],
    ["b", b],
  ])
    if (page) {
      // What this browser saw, for a failure that only happens elsewhere.
      const seen = await page
        .evaluate(() => ({
          url: location.pathname,
          focus: [document.hasFocus(), document.activeElement?.outerHTML.slice(0, 160)],
          status: [...document.querySelectorAll('[role="status"], [role="alert"]')]
            .map((one) => one.textContent.trim())
            .filter(Boolean),
          rows: [...document.querySelectorAll(".live-table tbody tr")]
            .slice(0, 8)
            .map((one) => [one.dataset.row, one.innerText.replaceAll(/\s+/g, " ")].join(": ")),
          events: globalThis.gridEvents?.slice(-40),
        }))
        .catch(String);
      console.error(`Browser ${name}: ${JSON.stringify(seen)}`);
      await page
        .screenshot({ path: `${output}/failure-${name}.png`, fullPage: true })
        .catch(() => {});
    }
  console.error("FAIL " + stage + "\n" + report.failure);
  if (errors.length) console.error("Page errors:\n" + errors.join("\n"));
  process.exitCode = 1;
} finally {
  // Delete only this run's scratch pages, including on failure.
  for (const page_id of report.fixtures) {
    try {
      const current = await call(a, "read_page", { page_id });
      await call(a, "delete_page", {
        page_id,
        revision: current.revision,
        nonce: crypto.randomUUID(),
      });
      await purgeTrashedFixture(
        (operation, args) => call(a, operation, args),
        page_id,
        () => ({ nonce: crypto.randomUUID() }),
      );
    } catch (error) {
      report.cleanupError = String(error);
      process.exitCode = 1;
    }
  }
  if (report.cleanupError) console.error("Cleanup: " + report.cleanupError);
  await writeFile(output + "/report.json", JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
