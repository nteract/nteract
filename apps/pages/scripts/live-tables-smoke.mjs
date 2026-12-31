// Local-only OIDC + real workerd qualification for live tables. Two people have
// one Page open. One inserts a table, shapes it and edits cells; the other sees
// each change arrive. An agent upserts rows over MCP while a person is editing
// another cell of the same row, and both edits survive. Two people edit one cell
// and the second is asked. A write the host doesn't answer is retried and shown
// as unsaved until it lands. Screenshots at desktop and phone widths.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { tableFromIPC } from "apache-arrow";
import { purgeTrashedFixture } from "./purge-fixture.mjs";
import {
  api,
  createMcpClient,
  createStepLogger,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";

const { origin, output, keys } = await smokeEnv({ requireOrigin: true, requireKeys: true });
const mcp = createMcpClient({ origin, keys, driver: "Live tables E2E agent" });
const browser = await launchSmokeBrowser({ isolateNetwork: true });
const report = { completed: [], errors: [], measurements: {} };
const complete = createStepLogger("Live tables E2E", report);
let owner;
let pageId;
let secondId;
const people = {};

async function signIn(name, options = {}) {
  const page = await signInLocal(browser, origin, "dev@localhost", {
    timeout: 30000,
    onPage: (opened) =>
      opened.on("pageerror", (error) => {
        report.errors.push(`${name} after step ${report.completed.length}: ${error.message}`);
      }),
    ...options,
  });
  page.setDefaultTimeout(10000);
  people[name] = page;
  return page;
}
const table = (page) => page.locator("section.wordgard-live-table .live-table");
const cell = (page, row, column) => table(page).locator(`[data-cell="${row} ${column}"]`);
const editor = (page) => table(page).locator("textarea.live-cell-editor");
const agent = async (args) => {
  const answer = await mcp("owner", "edit_table", { nonce: crypto.randomUUID(), ...args });
  assert.equal(answer.isError, false, JSON.stringify(answer.body));
  return answer.body;
};
/** Click a cell, replace its text and commit with `key`. */
async function type(page, row, column, text, key = "Enter") {
  await cell(page, row, column).click();
  await editor(page).fill(text);
  await page.keyboard.press(key);
}
const saved = (page) =>
  expect(table(page).locator("[data-save]")).toHaveCount(0, { timeout: 10000 });

try {
  owner = await signIn("owner");
  const made = await tool(owner, "create_page", {
    title: "Evals this week",
    markdown: "Every run lands here as it finishes. Leave a note on anything odd.",
    nonce: crypto.randomUUID(),
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  pageId = made.body.page_id;
  const other = await signIn("other");
  for (const page of [owner, other]) {
    await page.goto(`${origin}/p/${pageId}`);
    await expect(page.locator("wg-content").first()).toContainText("Every run lands", {
      timeout: 30000,
    });
  }

  // Insert from the toolbar; the other tab draws it with no reload.
  await owner.locator("wg-content p").first().click();
  await owner.keyboard.press("End");
  // Alt+F10 pins the formatting bar, which holds the Insert menu.
  await owner.keyboard.press("Alt+F10");
  await owner.getByRole("button", { name: "Insert", exact: true }).click();
  await owner.getByRole("menuitem", { name: "Insert live table" }).click();
  await expect(table(owner)).toBeVisible({ timeout: 15000 });
  await expect(table(other)).toBeVisible({ timeout: 15000 });
  await expect(table(other).locator(".live-table-count")).toHaveText("3 rows");
  const tableId = await owner.locator("section.wordgard-live-table").getAttribute("data-table-id");
  complete("a person inserts a live table and the other tab draws it");

  // Rename the table, add and rename a column, give it a type.
  await table(owner)
    .getByRole("button", { name: /Table title/ })
    .click();
  await owner.keyboard.type("Eval runs");
  await owner.keyboard.press("Enter");
  await expect(table(other).locator(".live-table-title")).toHaveText("Eval runs");
  await table(owner).getByRole("button", { name: "Add column" }).click();
  await table(other).locator("th", { hasText: "Column 4" }).waitFor();
  await table(owner)
    .getByRole("button", { name: /Column name: Column 4/ })
    .click();
  await owner.keyboard.type("Score");
  await owner.keyboard.press("Enter");
  await expect(table(other).locator("th", { hasText: "Score" })).toBeVisible();
  await table(owner).getByRole("button", { name: "Score column options" }).click();
  await owner.getByRole("menuitemradio", { name: "Number" }).click();
  const columns = async () =>
    (await tool(owner, "read_table", { page_id: pageId, table_id: tableId })).body.columns;
  await expect
    .poll(async () => (await columns()).find(({ name }) => name === "Score")?.type)
    .toBe("number");
  const score = (await columns()).find(({ name }) => name === "Score").column_id;
  complete("adding, renaming and typing a column reaches the other tab");

  // Type across a row with Tab, as in an inline table.
  await cell(owner, "row_1", "name").click();
  await owner.keyboard.type("Baseline");
  await owner.keyboard.press("Tab");
  await owner.keyboard.type("done");
  await owner.keyboard.press("Tab");
  await owner.keyboard.type("Holds up on the **long** set.");
  await owner.keyboard.press("Tab");
  await owner.keyboard.type("0.71");
  const committed = Date.now();
  await owner.keyboard.press("Enter");
  await expect(cell(other, "row_1", score)).toHaveText("0.71");
  report.measurements.commitToOtherTabMs = Date.now() - committed;
  await expect(cell(other, "row_1", "name")).toHaveText("Baseline");
  await expect(cell(other, "row_1", "status")).toHaveText("done");
  await saved(owner);
  complete("cells typed with Tab between them reach the other tab");

  // A value the column can't take stays on screen with its reason.
  await type(owner, "row_2", score, "high");
  await expect(table(owner).getByRole("alert")).toContainText("takes a number");
  await expect(cell(owner, "row_2", score)).toHaveText("high");
  await expect(cell(other, "row_2", score)).toHaveText("");
  await table(owner).getByRole("button", { name: "Discard" }).click();
  await expect(cell(owner, "row_2", score)).toHaveText("");
  complete("a value that doesn't fit its column is explained and not sent");

  // The agent writes other cells of the row a person has open.
  await cell(owner, "row_1", "notes").click();
  await editor(owner).fill("Checked by hand: the long set is fine.");
  await agent({
    page_id: pageId,
    table_id: tableId,
    upsert_rows: [
      { row_id: "row_1", cells: { status: "rerun", [score]: 0.74 } },
      { row_id: "run-88", cells: { name: "Tuned prompt", status: "running" } },
    ],
  });
  await expect(cell(owner, "row_1", "status")).toHaveText("rerun");
  await expect(cell(owner, "run-88", "name")).toHaveText("Tuned prompt");
  await expect(editor(owner)).toHaveValue("Checked by hand: the long set is fine.");
  await owner.keyboard.press("Enter");
  await saved(owner);
  for (const page of [owner, other]) {
    await expect(cell(page, "row_1", "notes")).toContainText("Checked by hand");
    await expect(cell(page, "row_1", "status")).toHaveText("rerun");
    await expect(cell(page, "row_1", score)).toHaveText("0.74");
  }
  const stored = (await tool(owner, "read_table", { page_id: pageId, table_id: tableId })).body;
  assert.deepEqual(stored.rows.find(({ row_id }) => row_id === "row_1").cells, {
    name: "Baseline",
    status: "rerun",
    notes: "Checked by hand: the long set is fine.",
    [score]: 0.74,
  });
  complete("an agent's MCP upsert and a person's open edit to the same row both survive");

  // Two people, one cell: the second commit is asked, not lost.
  await cell(owner, "row_2", "name").click();
  await editor(owner).fill("Mine");
  await type(other, "row_2", "name", "Theirs");
  await saved(other);
  await owner.keyboard.press("Enter");
  await expect(table(owner).getByRole("alert")).toContainText("Theirs");
  await expect(cell(owner, "row_2", "name")).toHaveText("Mine");
  const note = await table(owner).getByRole("alert").boundingBox();
  const asked = await table(owner).locator('tr[data-row-id="row_2"]').boundingBox();
  assert.ok(note.y + note.height <= asked.y + asked.height + 1, "the question stays in its row");
  await owner.screenshot({ path: `${output}/live-table-conflict.png` });
  await table(owner).getByRole("button", { name: "Keep mine" }).click();
  await expect(cell(other, "row_2", "name")).toHaveText("Mine");
  await saved(owner);
  complete("two edits to one cell ask the second person which to keep");

  // No answer from the host: the value stays, marked, and lands on its own.
  await owner.route("**/api/tables/*", (route) => route.abort());
  await type(owner, "row_3", "name", "Typed offline");
  await expect(table(owner)).toContainText("Not saved yet");
  await expect(cell(owner, "row_3", "name")).toHaveText("Typed offline");
  await expect(cell(other, "row_3", "name")).toHaveText("");
  await owner.unroute("**/api/tables/*");
  await expect(cell(other, "row_3", "name")).toHaveText("Typed offline", { timeout: 20000 });
  await saved(owner);
  complete("a write the host didn't answer is marked and retried until it lands");

  // Rows: add from the button, delete from the row's menu.
  await table(owner).getByRole("button", { name: "Add row" }).click();
  await expect(editor(owner)).toBeFocused();
  await owner.keyboard.type("Added by hand");
  await owner.keyboard.press("Enter");
  await expect(table(other).getByText("Added by hand")).toBeVisible();
  await expect(table(other).locator(".live-table-count")).toHaveText("5 rows");
  const doomed = table(owner).locator('tr[data-row-id="row_3"]');
  await doomed.hover();
  await doomed.getByRole("button", { name: "Row options" }).click();
  await owner.getByRole("menuitem", { name: "Delete row" }).click();
  await expect(table(other).locator(".live-table-count")).toHaveText("4 rows");
  await expect(cell(other, "row_3", "name")).toHaveCount(0);
  complete("adding and deleting rows reaches the other tab");

  // A delete can be undone from its notice, and from the keyboard.
  await table(owner).getByRole("button", { name: "Undo" }).click();
  await expect(cell(other, "row_3", "name")).toHaveText("Typed offline");
  assert.deepEqual(
    await table(other)
      .locator("tr[data-row-id]")
      .evaluateAll((list) => list.slice(0, 3).map((row) => row.dataset.rowId)),
    ["row_1", "row_2", "row_3"],
  );
  await owner.keyboard.press("ControlOrMeta+Shift+z");
  await expect(cell(other, "row_3", "name")).toHaveCount(0);
  await type(owner, "row_2", "name", "Oops");
  await expect(cell(other, "row_2", "name")).toHaveText("Oops");
  await owner.keyboard.press("ControlOrMeta+z");
  await expect(cell(other, "row_2", "name")).toHaveText("Mine");
  await saved(owner);
  await table(owner).getByRole("button", { name: "Notes column options" }).click();
  await owner.getByRole("menuitem", { name: "Delete column" }).click();
  await expect(table(other).locator("th", { hasText: "Notes" })).toHaveCount(0);
  await owner.keyboard.press("ControlOrMeta+z");
  await expect(cell(other, "row_1", "notes")).toContainText("Checked by hand");
  complete("undo and redo bring back a cell, a deleted row and a deleted column");

  // The keyboard keeps its place: a checkbox takes the focus from Tab, Shift+Tab
  // in the first cell stays, and someone else's write doesn't take it away.
  const focused = (page) =>
    page.evaluate(() => document.activeElement?.getAttribute("data-cell") ?? null);
  await agent({
    page_id: pageId,
    table_id: tableId,
    columns: [{ column_id: "ok", name: "OK", type: "checkbox", after_column_id: "name" }],
  });
  await expect(cell(owner, "row_1", "ok")).toBeVisible();
  await cell(owner, "row_1", "name").click();
  await owner.keyboard.press("Tab");
  assert.equal(await focused(owner), "row_1 ok");
  await owner.keyboard.press("Space");
  await expect(cell(other, "row_1", "ok")).toHaveAttribute("aria-checked", "true");
  await saved(owner);
  await agent({
    page_id: pageId,
    table_id: tableId,
    patch_rows: [{ row_id: "row_1", cells: { ok: false } }],
  });
  await expect(cell(owner, "row_1", "ok")).toHaveAttribute("aria-checked", "false");
  assert.equal(await focused(owner), "row_1 ok");
  await cell(owner, "row_1", "name").click();
  await owner.keyboard.press("Shift+Tab");
  await expect.poll(() => focused(owner)).toBe("row_1 name");
  // Escape drops the draft and leaves what someone else wrote meanwhile.
  await cell(owner, "row_1", "status").click();
  await editor(owner).fill("mine");
  await agent({
    page_id: pageId,
    table_id: tableId,
    patch_rows: [{ row_id: "row_1", cells: { status: "theirs" } }],
  });
  await expect(cell(other, "row_1", "status")).toHaveText("theirs");
  await owner.keyboard.press("Escape");
  await expect(cell(owner, "row_1", "status")).toHaveText("theirs");
  assert.equal(await focused(owner), "row_1 status");
  await expect(cell(other, "row_1", "status")).toHaveText("theirs");
  await agent({ page_id: pageId, table_id: tableId, delete_columns: ["ok"] });
  await expect(cell(owner, "row_1", "ok")).toHaveCount(0);
  complete("the keyboard keeps its place across checkboxes, edges and other people's writes");

  // Typed text outlives its row, and the browser asks before it leaves with any.
  await agent({ page_id: pageId, table_id: tableId, upsert_rows: [{ row_id: "brief" }] });
  await cell(owner, "brief", "name").click();
  await editor(owner).fill("Half a thought");
  const asks = owner.waitForEvent("dialog");
  void owner.evaluate(() => location.reload()).catch(() => {});
  const leaving = await asks;
  assert.equal(leaving.type(), "beforeunload");
  await leaving.dismiss();
  await expect(editor(owner)).toHaveValue("Half a thought");
  await agent({ page_id: pageId, table_id: tableId, delete_rows: ["brief"] });
  await expect(table(owner).getByRole("alert")).toContainText("Half a thought");
  await expect(table(owner)).toBeFocused();
  await table(owner).getByRole("button", { name: "Dismiss" }).click();
  complete("text typed into a row someone deletes is handed back");

  // Someone who may only read sees no controls, and gains and loses them live.
  const access = async (action) => {
    const { body } = await api(owner, `/api/access?page=${pageId}`);
    const answer = await api(owner, `/api/access?page=${pageId}`, {
      ...action,
      expected_revision: body.access.revision,
      nonce: crypto.randomUUID(),
    });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  };
  await access({ action: "invite", email: "alice@localhost", role: "viewer" });
  const alice = await signInLocal(browser, origin, "alice@localhost", { timeout: 30000 });
  alice.setDefaultTimeout(10000);
  people.alice = alice;
  await alice.goto(`${origin}/p/${pageId}`);
  await expect(cell(alice, "row_1", "name")).toHaveText("Baseline", { timeout: 30000 });
  const addRow = table(alice).getByRole("button", { name: "Add row" });
  await expect(addRow).toHaveCount(0);
  await cell(alice, "row_1", "name").click();
  await expect(editor(alice)).toHaveCount(0);
  const attempt = await alice.evaluate(
    async ([page, id]) =>
      (
        await fetch(`/api/tables/${id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ page_id: page, title: "Taken" }),
        })
      ).status,
    [pageId, tableId],
  );
  assert.equal(attempt, 403);
  const { principal } = (await tool(alice, "page_cards", { page_ids: [pageId] })).body;
  await access({ action: "set_role", principal, role: "editor" });
  await expect(addRow).toBeVisible({ timeout: 20000 });
  await type(alice, "row_2", "status", "queued");
  await expect(cell(owner, "row_2", "status")).toHaveText("queued");
  await access({ action: "set_role", principal, role: "viewer" });
  await expect(addRow).toHaveCount(0, { timeout: 20000 });
  // A reader can't show the table on a Page of their own.
  const own = await tool(alice, "create_page", { title: "Alice's", nonce: crypto.randomUUID() });
  const taken = await api(alice, `/api/tables/${tableId}/place`, { on: own.body.page_id });
  assert.deepEqual([taken.status, taken.body.code], [403, "table_read_only"]);
  complete("a reader can't edit, and the controls follow their access");

  // The same table on a second Page, shown its own way, and on its own page.
  const second = await tool(owner, "create_page", {
    title: "Failures only",
    markdown: "The same runs, sorted by name.",
    nonce: crypto.randomUUID(),
  });
  secondId = second.body.page_id;
  const read = await tool(owner, "read_page", { page_id: secondId });
  const stale = await tool(owner, "edit_page", {
    page_id: secondId,
    revision: read.body.revision,
    nonce: crypto.randomUUID(),
    operations: [
      { op: "insert_node", type: "live-table", attrs: { table_id: tableId } },
      { op: "replace_match", match_text: "Not on this Page", replacement: "x" },
    ],
  });
  assert.notEqual(stale.status, 200);
  const shared = await api(owner, `/api/tables/${tableId}/places`, {});
  assert.equal(shared.body.places.length, 1, "a refused edit shares nothing");
  const placed = await tool(owner, "edit_page", {
    page_id: secondId,
    revision: read.body.revision,
    nonce: crypto.randomUUID(),
    operations: [
      { op: "insert_node", type: "live-table", attrs: { table_id: tableId, sort: "-name" } },
    ],
  });
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  await other.goto(`${origin}/p/${secondId}`);
  await expect(cell(other, "row_1", "name")).toHaveText("Baseline", { timeout: 30000 });
  const shownOrder = (page) =>
    table(page)
      .locator("tr[data-row-id]")
      .evaluateAll((list) => list.map((row) => row.dataset.rowId));
  const names = async (page) =>
    Promise.all((await shownOrder(page)).map((id) => cell(page, id, "name").textContent()));
  const sorted = await names(other);
  assert.deepEqual(
    sorted.filter(Boolean),
    sorted.filter(Boolean).sort((a, b) => b.localeCompare(a)),
    "the node's sort",
  );
  assert.equal((await shownOrder(owner))[0], "row_1", "the first Page keeps its own order");
  await type(owner, "row_1", "name", "Baseline v2");
  await expect(cell(other, "row_1", "name")).toHaveText("Baseline v2");
  await type(other, "row_1", "name", "Baseline");
  await expect(cell(owner, "row_1", "name")).toHaveText("Baseline");
  await expect(table(other).getByText("can't see this table yet")).toHaveCount(0);
  complete("one table on two Pages is one table, with an order of its own on each");

  // Someone invited to the second Page alone sees the table there, live, to read.
  await access({ action: "set_role", principal, role: "none" });
  const acl = await tool(owner, "get_page_access", { page_id: secondId });
  const invited = await tool(owner, "manage_page_access", {
    page_id: secondId,
    action: "set_role",
    principal,
    role: "editor",
    expected_revision: acl.body.access?.revision ?? 0,
    nonce: crypto.randomUUID(),
  });
  assert.equal(invited.status, 200, JSON.stringify(invited.body));
  await alice.goto(`${origin}/p/${secondId}`);
  await expect(cell(alice, "row_1", "name")).toHaveText("Baseline", { timeout: 30000 });
  await expect(table(alice).getByRole("button", { name: /Add row|New row/ })).toHaveCount(0);
  await expect(table(alice).getByRole("link", { name: "Open table" })).toHaveCount(0);
  await type(owner, "row_1", "name", "Baseline v3");
  await expect(cell(alice, "row_1", "name")).toHaveText("Baseline v3");
  await type(owner, "row_1", "name", "Baseline");
  await expect(cell(alice, "row_1", "name")).toHaveText("Baseline");
  complete("someone with one Page sees its table live, and can't edit or open it");

  // A chart, an agent's own cards and a Sift table, all reading the same rows.
  const change = async (...operations) => {
    const { body } = await tool(owner, "read_page", { page_id: secondId });
    const answer = await tool(owner, "edit_page", {
      page_id: secondId,
      revision: body.revision,
      nonce: crypto.randomUUID(),
      operations,
    });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  };
  const data = { runs: { source_id: tableId } };
  const view = { op: "set_view", view_revision: null, data };
  await change({
    ...view,
    view_id: "by-name",
    title: "Runs by name",
    spec: {
      data: { name: "runs" },
      mark: "bar",
      encoding: { y: { field: "Name", type: "nominal" }, x: { aggregate: "count" } },
    },
  });
  await change({
    op: "set_source",
    source_id: "cards",
    name: "Cards",
    source_revision: null,
    media_type: "text/javascript",
    text: `import { createRender, useData } from "@nteract/view";
const born = Math.random();
export const render = createRender(function Cards() {
  const rows = useData("runs");
  return <div data-born={born}>{rows.map((row) => <article key={row.row_id}><h3>{row.Name}</h3></article>)}</div>;
});`,
  });
  await change({ ...view, view_id: "cards", title: "Cards", module: { source_id: "cards" } });
  await change(
    { op: "insert_node", type: "view", attrs: { view_id: "by-name" } },
    { op: "insert_node", type: "view", attrs: { view_id: "cards" } },
    { op: "insert_node", type: "dataframe", attrs: { binding: { source_id: tableId } } },
  );
  await agent({
    table_id: tableId,
    upsert_rows: [
      { row_id: "row_1", cells: { notes: Array(40).fill("A long note.").join("\n\n") } },
    ],
  });
  const longNote = cell(alice, "row_1", "notes");
  await expect(longNote).toHaveAttribute("aria-expanded", "false");
  const cut = await longNote.evaluate((node) => node.clientHeight);
  await longNote.click();
  await expect(longNote).toHaveAttribute("aria-expanded", "true");
  assert.ok(
    (await longNote.evaluate((node) => node.clientHeight)) > cut * 2,
    "the whole note shows",
  );
  await longNote.click();
  const visual = (id) => alice.locator(`.wordgard-view-embed[data-view-id="${id}"]`);
  const chart = visual("by-name");
  const cards = visual("cards").frameLocator("iframe");
  const sift = alice.locator(".wordgard-dataframe-table");
  await chart.scrollIntoViewIfNeeded();
  const bar = (name) =>
    chart.frameLocator("iframe").locator(`svg [aria-label*="Name: ${name}"]`).first();
  await expect(bar("Baseline")).toBeVisible({ timeout: 30000 });
  await visual("cards").scrollIntoViewIfNeeded();
  await expect(cards.locator("h3", { hasText: "Baseline" })).toBeVisible({ timeout: 30000 });
  await sift.scrollIntoViewIfNeeded();
  await expect(sift.getByText("Baseline").first()).toBeVisible({ timeout: 30000 });
  const born = await cards.locator("[data-born]").getAttribute("data-born");
  const frame = await chart.locator("iframe").elementHandle();
  const requests = [];
  alice.on("request", (request) => requests.push(request.url()));
  const changed = Date.now();
  await agent({
    table_id: tableId,
    upsert_rows: [{ row_id: "row_1", cells: { name: "Renamed" } }],
  });
  await expect(sift.getByText("Renamed").first()).toBeVisible();
  await expect(cards.locator("h3", { hasText: "Renamed" })).toBeVisible();
  await expect(bar("Renamed")).toBeAttached();
  report.measurements.agentEditToVisualsMs = Date.now() - changed;
  await alice.screenshot({ path: `${output}/live-table-visuals.png` });
  assert.equal(await cards.locator("[data-born]").getAttribute("data-born"), born);
  assert.ok(await frame.evaluate((node) => node.isConnected), "the chart wasn't mounted again");
  assert.deepEqual(
    requests.filter((url) => /\/api\/tables\/|\/assets\//.test(url)),
    [],
    "an edit downloads nothing",
  );
  await agent({
    table_id: tableId,
    upsert_rows: [{ row_id: "row_1", cells: { name: "Baseline" } }],
  });
  await expect(bar("Baseline")).toBeAttached();
  await alice.close();
  delete people.alice;
  complete("a chart, an agent's cards and a Sift table follow the rows with no reload");

  // Keep a sort for everyone, in the node.
  const saveView = table(owner).getByRole("button", { name: "Save view" });
  await expect(saveView).toHaveCount(0);
  await table(owner).getByRole("button", { name: "Name column options" }).click();
  await owner.getByRole("menuitem", { name: "Sort descending" }).first().click();
  await saveView.click();
  await expect(saveView).toHaveCount(0);
  // Someone who opens the Page after that gets it.
  await other.goto(`${origin}/p/${pageId}`);
  await expect(cell(other, "row_1", "name")).toHaveText("Baseline", { timeout: 30000 });
  await expect.poll(() => shownOrder(other)).toEqual(await shownOrder(owner));
  assert.notEqual((await shownOrder(other))[0], "row_1");
  await expect(
    table(other).locator("th", { hasText: "Name" }).and(other.locator("[aria-sort]")),
  ).toHaveAttribute("aria-sort", "descending");
  await other.goto(`${origin}/p/${secondId}`);
  await expect(cell(other, "row_1", "name")).toHaveText("Baseline", { timeout: 30000 });
  complete("a person keeps a sort for everyone who opens the Page");

  // Full screen, with where it is shown and what changed.
  await table(owner).getByRole("link", { name: "Open table" }).click();
  await owner.waitForURL(`${origin}/t/${tableId}`);
  await expect(cell(owner, "row_1", "name")).toHaveText("Baseline", { timeout: 30000 });
  // The address opens it with no Page first, and looks the same.
  const look = () =>
    cell(owner, "row_1", "name").evaluate((node) => {
      const { borderBottom, padding } = getComputedStyle(node.closest("td"));
      return { borderBottom, padding, height: node.closest("tr").clientHeight };
    });
  const before = await look();
  await owner.reload();
  await expect(cell(owner, "row_1", "name")).toHaveText("Baseline", { timeout: 30000 });
  await expect.poll(look).toEqual(before);
  assert.match(before.borderBottom, /^1px solid/, "rows have lines, as in a Page");
  await expect(owner).toHaveTitle(/Eval runs/);
  const places = owner.locator(".live-table-places");
  await expect(places.getByRole("link")).toHaveText(["Evals this week", "Failures only"]);
  await agent({ table_id: tableId, delete_rows: ["run-88"] });
  await expect(cell(other, "run-88", "name")).toHaveCount(0);
  await owner.getByRole("button", { name: "History" }).click();
  const latest = owner.locator(".live-table-history li").first();
  await expect(latest).toContainText("Deleted “Tuned prompt”");
  await expect(latest).toContainText("Live tables E2E agent");
  const byAlice = owner.locator(".live-table-history-who", { hasText: "Alice Example" });
  await expect(byAlice.first()).toHaveText(/^Alice Example ·/);
  await owner.screenshot({ path: `${output}/live-table-page.png` });
  await latest.getByRole("button", { name: /Undo/ }).click();
  await expect(cell(other, "run-88", "name")).toHaveText("Tuned prompt");
  await expect(owner.locator(".live-table-history li").first()).toContainText(
    "Undid change to “Tuned prompt”",
  );
  complete("the table's own page says where it is and undoes an agent's edit");

  // The whole table, encoded by the Worker's own WASM.
  const whole = await owner.evaluate(async (id) => {
    const read = async (format, headers = {}) => {
      const answer = await fetch(`/api/tables/${id}/rows.${format}`, {
        headers,
        cache: "no-store",
      });
      const bytes = new Uint8Array(await answer.arrayBuffer());
      return {
        status: answer.status,
        etag: answer.headers.get("etag"),
        start: String.fromCharCode(...bytes.slice(0, 4)),
        bytes: Array.from(bytes),
      };
    };
    const [parquet, arrow] = [await read("parquet"), await read("arrow")];
    return { parquet, arrow, again: await read("arrow", { "If-None-Match": arrow.etag }) };
  }, tableId);
  assert.deepEqual([whole.parquet.status, whole.parquet.start], [200, "PAR1"]);
  const encoded = tableFromIPC(new Uint8Array(whole.arrow.bytes));
  assert.ok(encoded.numRows > 0, "the Arrow table has rows");
  assert.equal(encoded.schema.fields[0].name, "row_id");
  assert.equal(whole.again.status, 304);
  complete("the whole table reads as Parquet and as Arrow, and says when it hasn't changed");

  // Taking it off a Page ends that Page's share; the table is still the owner's.
  const removed = await api(owner, `/api/tables/${tableId}/place`, { on: secondId, remove: true });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  await owner.reload();
  await expect(places.getByRole("link")).toHaveText(["Evals this week"]);
  await other.reload();
  await expect(table(other).first()).toContainText("can't see this table yet", {
    timeout: 30000,
  });
  await table(other).getByRole("button", { name: "Show it to them" }).click();
  await expect(other.getByText("can't see this table yet")).toHaveCount(0);
  const foreign = await fetch(`${origin}/api/tables/${tableId}/read`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://elsewhere.test" },
    body: "{}",
  });
  assert.ok([401, 403].includes(foreign.status), `another site is refused: ${foreign.status}`);
  complete("a table taken off a Page says so and can be shared again");
  for (const page of [owner, other]) {
    await page.goto(`${origin}/p/${pageId}`);
    await expect(cell(page, "row_1", "name")).toHaveText("Baseline", { timeout: 30000 });
  }
  await table(owner).getByRole("button", { name: "Name column options" }).click();
  await owner.getByRole("menuitem", { name: "Clear sort" }).click();
  await saveView.click();
  await expect.poll(async () => (await shownOrder(other))[0]).toBe("row_1");
  complete("clearing the kept sort reaches a tab that has the Page open");

  // The table at a size agents write, in batches over MCP.
  const statuses = ["done", "running", "failed", "queued"];
  const rows = Array.from({ length: 1683 }, (_, i) => ({
    row_id: `run-${1000 + i}`,
    cells: {
      name: `Run ${1000 + i}`,
      status: statuses[i % statuses.length],
      [score]: i % 5 === 4 ? null : Math.round(500 + ((i * 37) % 450)) / 1000,
      notes:
        i % 3 === 0
          ? `Compared with **run ${999 + i}**.\n\n- Long set: steady\n- Short set: \`${i % 9}\` regressions`
          : null,
    },
  }));
  const wrote = Date.now();
  for (let at = 0; at < rows.length; at += 600)
    await agent({ page_id: pageId, table_id: tableId, upsert_rows: rows.slice(at, at + 600) });
  report.measurements.agentWrite1683RowsMs = Date.now() - wrote;
  await expect(table(other).locator(".live-table-count")).toHaveText("1,687 rows", {
    timeout: 30000,
  });
  report.measurements.drawnRows = await table(other).locator("tr[data-row-id]").count();
  assert.ok(report.measurements.drawnRows < 400, "rows far from view aren't drawn");
  const edit = Date.now();
  await type(owner, "row_1", "status", "done");
  await expect(cell(other, "row_1", "status")).toHaveText("done");
  report.measurements.editAt1687RowsMs = Date.now() - edit;
  await table(owner).getByRole("searchbox", { name: "Find rows" }).fill("run 2682");
  await expect(table(owner).locator(".live-table-count")).toContainText("of 1,687 rows");
  await table(owner).getByRole("searchbox", { name: "Find rows" }).fill("");
  await saved(owner);
  complete("a table of 1,687 rows draws in part and still edits");

  await owner.mouse.move(0, 0);
  await owner.waitForTimeout(1600);
  await owner.screenshot({ path: `${output}/live-table-desktop.png` });
  await expect(table(owner).locator("td .live-markdown strong").first()).toBeVisible();
  await owner.emulateMedia({ colorScheme: "dark" });
  await owner.waitForTimeout(400);
  await owner.screenshot({ path: `${output}/live-table-dark.png` });
  await owner.emulateMedia({ colorScheme: "light" });
  complete("the grid draws a markdown column formatted");

  // A phone scrolls the grid sideways with its first column pinned.
  const phone = await signIn("phone", {
    viewport: { width: 390, height: 844 },
    contextOptions: { hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  });
  await phone.goto(`${origin}/p/${pageId}`);
  await expect(cell(phone, "row_1", "name")).toBeVisible({ timeout: 30000 });
  await expect(table(phone).getByRole("button", { name: "Save view" })).toHaveCount(0);
  await table(phone).scrollIntoViewIfNeeded();
  await phone.waitForTimeout(400);
  await phone.screenshot({ path: `${output}/live-table-phone.png` });
  /** How far the first cell and its header sit from the scroller's edge once it
   * is scrolled, and whether that header is on top there. */
  const pinned = () =>
    table(phone)
      .locator(".live-table-scroll")
      .evaluate(async (scroller) => {
        scroller.scrollTo(160, 400);
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const edge = scroller.getBoundingClientRect().left;
        const header = scroller.querySelector("th");
        const box = header.getBoundingClientRect();
        const top = document.elementFromPoint(box.left + 12, box.top + box.height / 2);
        return {
          scrolled: scroller.scrollLeft > 100 && scroller.scrollTop > 100,
          header: Math.round(box.left - edge) <= 1,
          cell:
            Math.round(
              scroller.querySelector("tr[data-row-id] > td").getBoundingClientRect().left - edge,
            ) <= 1,
          top: header.contains(top),
        };
      });
  const held = { scrolled: true, header: true, cell: true, top: true };
  await expect.poll(pinned).toEqual(held);
  const fits = async () => {
    const overflow = await phone.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflow <= 1, `the Page scrolls sideways by ${overflow}px on a phone`);
  };
  await fits();
  complete("a phone draws the grid, and the Page doesn't scroll sideways");
  await phone.goto(`${origin}/t/${tableId}`);
  await expect(cell(phone, "row_1", "name")).toBeVisible({ timeout: 30000 });
  await expect.poll(pinned).toEqual(held);
  await phone.screenshot({ path: `${output}/live-table-page-phone.png` });
  await fits();
  complete("the first column stays in view on a Page and on the table's own page");

  await other.reload();
  await expect(table(other)).toBeVisible({ timeout: 30000 });
  await expect(cell(other, "row_1", "status")).toHaveText("done");
  complete("a reload draws the same table");

  await owner.goto(`${origin}/t/${tableId}`);
  await owner.getByRole("button", { name: "Table options" }).click({ timeout: 30000 });
  await owner.getByRole("menuitem", { name: "Delete table" }).click();
  const dialog = owner.getByRole("alertdialog", { name: /Delete .*Eval runs/ });
  await expect(dialog).toContainText("1,687 rows");
  await expect(dialog).toContainText("2 Pages");
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  await expect(other.locator("section.wordgard-live-table")).toContainText(
    "This table was permanently deleted.",
  );
  const deleted = await api(owner, `/api/tables/${tableId}/read`, {});
  assert.deepEqual([deleted.status, deleted.body.code], [410, "table_deleted"]);
  complete("the owner previews and deletes a shared table and the open Page reports its deletion");

  // Trash keeps a table. Deleting its only Page for good deletes it.
  const shortPage = await tool(owner, "create_page", {
    title: "Short lived",
    nonce: crypto.randomUUID(),
  });
  const doomedId = shortPage.body.page_id;
  const makeNonce = crypto.randomUUID();
  const short = { title: "Short lived", columns: [{ column_id: "name" }], nonce: makeNonce };
  const madeShort = await tool(owner, "edit_table", { page_id: doomedId, ...short });
  assert.equal(madeShort.status, 200, JSON.stringify(madeShort.body));
  const shortId = madeShort.body.table_id;
  const must = async (operation, args) => {
    const result = await tool(owner, operation, args);
    assert.equal(result.status, 200, `${operation}: ${JSON.stringify(result.body)}`);
    return result.body;
  };
  await must("delete_page", { page_id: doomedId, nonce: crypto.randomUUID() });
  await must("restore_page", { page_id: doomedId, nonce: crypto.randomUUID() });
  assert.equal((await must("read_table", { table_id: shortId })).title, "Short lived");
  await must("delete_page", { page_id: doomedId, nonce: crypto.randomUUID() });
  const preview = await must("purge_page", { page_id: doomedId, action: "preview" });
  assert.deepEqual(preview.live_tables.deleted, [{ table_id: shortId, title: short.title }]);
  await must("purge_page", {
    page_id: doomedId,
    action: "confirm",
    preview_token: preview.preview_token,
    nonce: crypto.randomUUID(),
  });
  const gone = await tool(owner, "read_table", { table_id: shortId });
  assert.deepEqual([gone.status, gone.body.code], [404, "table_not_found"]);
  await expect
    .poll(async () => (await tool(owner, "edit_table", { page_id: pageId, ...short })).body.code)
    .toBe("table_deleted");
  complete("purging a table's only Page names the table before deleting it for good");

  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack ?? String(error);
  process.exitCode = 1;
  for (const [name, page] of Object.entries(people))
    await page.screenshot({ path: `${output}/failure-${name}.png` }).catch(() => {});
} finally {
  if (pageId && owner)
    try {
      const nonce = () => ({ nonce: crypto.randomUUID() });
      const invoke = async (operation, args) => {
        const result = await tool(owner, operation, args);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        return result.body;
      };
      for (const id of [pageId, secondId].filter(Boolean)) {
        await invoke("delete_page", { page_id: id, ...nonce() });
        await purgeTrashedFixture(invoke, id, async () => nonce());
      }
      report.cleaned = true;
    } catch (error) {
      report.cleaned = false;
      report.cleanupError = error.message;
      process.exitCode = 1;
    }
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
