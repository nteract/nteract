// Local-only OIDC + real workerd qualification for live tables. An agent makes a
// table and shows it on a Page; two people see each of its edits arrive in Sift
// with no reload. Then who can see it, a second Page, a chart and an agent's own
// cards over the same rows, the table's own page with its history and undo, 1,683
// rows, a phone, and deletion. Screenshots at desktop and phone widths.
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
/** The table's frame on a Page, and the rows on the table's own page. */
const table = (page) => page.locator(".wordgard-dataframe-table");
const rowsOf = (page) => page.locator(".live-table-page-canvas");
const shows = (place, text, options = { timeout: 30000 }) =>
  expect(place.getByText(text, { exact: true }).first()).toBeVisible(options);
const agent = async (args) => {
  const answer = await mcp("owner", "edit_table", { nonce: crypto.randomUUID(), ...args });
  assert.equal(answer.isError, false, JSON.stringify(answer.body));
  return answer.body;
};
/** Change a Page as its owner's agent does. */
const change = async (id, ...operations) => {
  const { body } = await tool(owner, "read_page", { page_id: id });
  return tool(owner, "edit_page", {
    page_id: id,
    revision: body.revision,
    nonce: crypto.randomUUID(),
    operations,
  });
};
const done = (answer) => assert.equal(answer.status, 200, JSON.stringify(answer.body));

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

  // An agent makes a table and shows it; both tabs draw it with no reload.
  const { table_id: tableId } = await agent({
    page_id: pageId,
    title: "Eval runs",
    columns: [
      { column_id: "name", name: "Name", type: "text" },
      { column_id: "status", name: "Status", type: "tag" },
      { column_id: "score", name: "Score", type: "number" },
      { column_id: "notes", name: "Notes", type: "markdown" },
    ],
    upsert_rows: [
      { row_id: "row_1", cells: { name: "Baseline", status: "done", score: 0.71 } },
      { row_id: "run-88", cells: { name: "Tuned prompt", status: "running" } },
    ],
  });
  const node = { op: "insert_node", type: "dataframe", attrs: { binding: { source_id: tableId } } };
  done(await change(pageId, node));
  for (const page of [owner, other]) {
    await shows(table(page), "Baseline");
    await expect(table(page).locator(".wordgard-dataframe-title")).toHaveText("Eval runs");
  }
  const { body: read } = await tool(owner, "read_page", { page_id: pageId });
  assert.match(
    JSON.stringify(read),
    new RegExp(`\\[Dataframe: Table; source: ${tableId}`),
    "an agent reading the Page finds its id",
  );
  complete("an agent makes a table, shows it on a Page, and two open tabs draw it");

  // A log grows a row at a time, and nobody reloads.
  const wroteRow = Date.now();
  await agent({
    table_id: tableId,
    upsert_rows: [{ row_id: "run-89", cells: { name: "Longer set" } }],
  });
  await shows(table(other), "Longer set");
  report.measurements.agentEditToTabMs = Date.now() - wroteRow;
  await agent({
    table_id: tableId,
    title: "Eval log",
    patch_rows: [{ row_id: "run-89", cells: { name: "Longer set, rerun" } }],
  });
  for (const page of [owner, other]) {
    await shows(table(page), "Longer set, rerun");
    await expect(table(page).locator(".wordgard-dataframe-title")).toHaveText("Eval log");
  }
  complete("a new row, a changed cell and a new title reach both tabs");

  // Someone who may only read sees the rows and can't change them.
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
  await shows(table(alice), "Baseline");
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
  // A reader can't show the table on a Page of their own.
  const own = await tool(alice, "create_page", { title: "Alice's", nonce: crypto.randomUUID() });
  const taken = await api(alice, `/api/tables/${tableId}/place`, { on: own.body.page_id });
  assert.deepEqual([taken.status, taken.body.code], [403, "table_read_only"]);
  complete("a reader sees the rows, and can't write them or show them elsewhere");

  // The same table on a second Page.
  const second = await tool(owner, "create_page", {
    title: "Failures only",
    markdown: "The same runs, for the people who fix them.",
    nonce: crypto.randomUUID(),
  });
  secondId = second.body.page_id;
  const stale = await change(secondId, node, {
    op: "replace_match",
    match_text: "Not on this Page",
    replacement: "x",
  });
  assert.notEqual(stale.status, 200);
  const shared = await api(owner, `/api/tables/${tableId}/places`, {});
  assert.equal(shared.body.places.length, 1, "a refused edit shares nothing");
  done(await change(secondId, node));
  await other.goto(`${origin}/p/${secondId}`);
  await shows(table(other), "Baseline");
  await expect(table(other).getByText("can't see this table yet")).toBeHidden();
  complete("one table shows on two Pages, and a refused edit shares nothing");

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
  await shows(table(alice), "Baseline");
  await expect(table(alice).getByRole("link", { name: "Open table" })).toBeHidden();
  await expect(table(other).getByRole("link", { name: "Open table" })).toBeVisible();
  const rename = (name) =>
    agent({ table_id: tableId, upsert_rows: [{ row_id: "row_1", cells: { name } }] });
  await rename("Baseline v3");
  await shows(table(alice), "Baseline v3");
  await rename("Baseline");
  await shows(table(alice), "Baseline");
  complete("someone with one Page sees its table live, and can't edit or open it");

  // A chart, an agent's own cards and a Sift table, all reading the same rows.
  const data = { runs: { source_id: tableId } };
  const view = { op: "set_view", view_revision: null, data };
  done(
    await change(secondId, {
      ...view,
      view_id: "by-name",
      title: "Runs by name",
      spec: {
        data: { name: "runs" },
        mark: "bar",
        encoding: { y: { field: "Name", type: "nominal" }, x: { aggregate: "count" } },
      },
    }),
  );
  done(
    await change(secondId, {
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
    }),
  );
  done(
    await change(secondId, {
      ...view,
      view_id: "cards",
      title: "Cards",
      module: { source_id: "cards" },
    }),
  );
  done(
    await change(
      secondId,
      { op: "insert_node", type: "view", attrs: { view_id: "by-name" } },
      { op: "insert_node", type: "view", attrs: { view_id: "cards" } },
    ),
  );
  const visual = (id) => alice.locator(`.wordgard-view-embed[data-view-id="${id}"]`);
  const chart = visual("by-name");
  const cards = visual("cards").frameLocator("iframe");
  const sift = table(alice);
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

  // The table's own page, with where it is shown and what changed.
  await table(owner).getByRole("link", { name: "Open table" }).click();
  await owner.waitForURL(`${origin}/t/${tableId}`);
  await shows(rowsOf(owner), "Baseline");
  // The address opens it with no Page first.
  await owner.reload();
  await shows(rowsOf(owner), "Baseline");
  await expect(owner).toHaveTitle(/Eval log/);
  const places = owner.locator(".live-table-places");
  await expect(places.getByRole("link")).toHaveText(["Evals this week", "Failures only"]);
  await agent({ table_id: tableId, delete_rows: ["run-88"] });
  await expect(table(other).getByText("Tuned prompt", { exact: true })).toHaveCount(0);
  await owner.getByRole("button", { name: "History" }).click();
  const latest = owner.locator(".live-table-history li").first();
  await expect(latest).toContainText("Deleted “Tuned prompt”");
  await expect(latest).toContainText("Live tables E2E agent");
  await owner.screenshot({ path: `${output}/live-table-page.png` });
  await latest.getByRole("button", { name: /Undo/ }).click();
  await shows(table(other), "Tuned prompt");
  await expect(owner.locator(".live-table-history li").first()).toContainText(
    "Undid change to “Tuned prompt”",
  );
  complete("the table's own page says where it is, and a person undoes an agent's edit there");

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
  await expect(table(other)).toContainText("can't see this table yet", { timeout: 30000 });
  await table(other).getByRole("button", { name: "Show it to them" }).click();
  await expect(other.getByText("can't see this table yet")).toBeHidden();
  await expect(table(other).getByRole("link", { name: "Open table" })).toBeVisible();
  const foreign = await fetch(`${origin}/api/tables/${tableId}/read`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://elsewhere.test" },
    body: "{}",
  });
  assert.ok([401, 403].includes(foreign.status), `another site is refused: ${foreign.status}`);
  complete("a table taken off a Page says so and can be shared again");
  for (const page of [owner, other]) {
    await page.goto(`${origin}/p/${pageId}`);
    await shows(table(page), "Baseline");
  }

  // The table at a size agents write, in batches over MCP.
  const statuses = ["done", "running", "failed", "queued"];
  const rows = Array.from({ length: 1683 }, (_, i) => ({
    row_id: `run-${1000 + i}`,
    cells: {
      name: `Run ${1000 + i}`,
      status: statuses[i % statuses.length],
      score: i % 5 === 4 ? null : Math.round(500 + ((i * 37) % 450)) / 1000,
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
  // Sift counts the distinct names it doesn't list: three are named.
  await expect(table(other)).toContainText("1683 others", { timeout: 30000 });
  const edit = Date.now();
  await rename("Baseline, again");
  await shows(table(other), "Baseline, again");
  report.measurements.editAt1686RowsMs = Date.now() - edit;
  complete("a table of 1,686 rows draws and still follows an edit");

  await table(owner).scrollIntoViewIfNeeded();
  await owner.mouse.move(0, 0);
  await owner.waitForTimeout(1600);
  await owner.screenshot({ path: `${output}/live-table-desktop.png` });
  await owner.emulateMedia({ colorScheme: "dark" });
  await owner.waitForTimeout(400);
  await owner.screenshot({ path: `${output}/live-table-dark.png` });
  await owner.emulateMedia({ colorScheme: "light" });

  const phone = await signIn("phone", {
    viewport: { width: 390, height: 844 },
    contextOptions: { hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  });
  await phone.goto(`${origin}/p/${pageId}`);
  await shows(table(phone), "Baseline, again");
  await table(phone).scrollIntoViewIfNeeded();
  await phone.waitForTimeout(400);
  await phone.screenshot({ path: `${output}/live-table-phone.png` });
  const fits = async () => {
    const overflow = await phone.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflow <= 1, `the Page scrolls sideways by ${overflow}px on a phone`);
  };
  await fits();
  await phone.goto(`${origin}/t/${tableId}`);
  await shows(rowsOf(phone), "Baseline, again");
  await phone.screenshot({ path: `${output}/live-table-page-phone.png` });
  await fits();
  complete("a phone shows the table on a Page and on its own page, with no sideways scroll");

  await owner.goto(`${origin}/t/${tableId}`);
  await owner.getByRole("button", { name: "Table options" }).click({ timeout: 30000 });
  await owner.getByRole("menuitem", { name: "Delete table" }).click();
  const dialog = owner.getByRole("alertdialog", { name: /Delete .*Eval log/ });
  await expect(dialog).toContainText("1,686 rows");
  await expect(dialog).toContainText("2 Pages");
  await dialog.getByRole("button", { name: "Delete permanently" }).click();
  await expect(table(other)).toContainText("This table was permanently deleted.");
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
