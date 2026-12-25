// A person keys an existing inline table, and people and an agent edit its
// rows together.
//
// Two browser tabs of one Page and an MCP agent with a fixture API key. The
// agent's requests name rows by key at revisions the Page has moved past,
// while a person types in another cell of the same row.
//
// Runs under local-sharing-e2e.mjs --keyed-tables, which supplies
// PAGES_ORIGIN, PAGES_SCREENSHOTS and PAGES_E2E_KEY_FILE.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { purgeTrashedFixture } from "./purge-fixture.mjs";
import { createMcpClient, launchSmokeBrowser, signIn, smokeEnv, tool } from "./smoke-harness.ts";

const { origin, output, keys } = await smokeEnv({
  defaultOutput: "/tmp/pages-keyed-tables-browser",
  requireKeys: true,
});
const browser = await launchSmokeBrowser();
const callMcp = createMcpClient({ origin, keys, driver: "E2E agent" });
const report = { completed: [], errors: [] };
const checkpoint = (name) => {
  report.completed.push(name);
  console.log("PASS " + name);
};
const mcp = async (operation, args) => {
  const { isError, body } = await callMcp("owner", operation, args);
  return { error: isError, body };
};

const table = (page) => page.locator("article wg-content table").first();
const row = (page, key) =>
  table(page)
    .locator("tr")
    .filter({ has: page.locator("td, th").first().getByText(key, { exact: true }) });
const cell = (page, key, column) => row(page, key).locator("td, th").nth(column);
/** The keys as drawn from top to bottom, hidden rows left out. */
const drawn = (page) =>
  table(page).evaluate((element) =>
    [...element.querySelectorAll("tr")]
      .filter((tr) => tr.getClientRects().length)
      .map((tr) => [tr.getBoundingClientRect().top, tr.cells[0].textContent])
      .sort(([a], [b]) => a - b)
      .slice(1)
      .map(([, key]) => key),
  );
async function caretAtEnd(page, target) {
  await target.scrollIntoViewIfNeeded();
  await target.click();
  await target.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  // Browser selectionchange is asynchronous; Wordgard must see it before input.
  await page.waitForTimeout(50);
}

let a, b;
try {
  const onError = (error) => report.errors.push(String(error));
  a = await signIn(browser, origin, "dev@localhost", { onError });
  b = await a.context().newPage();
  b.on("pageerror", onError);
  const markdown = [
    "Release tracker for this week.",
    "",
    "| ID | Status | Owner | Cost |",
    "| --- | --- | --- | ---: |",
    "| PAY-14 | Open | alice | 1200 |",
    "| PAY-9 | Open |  | 30 |",
    "| PAY-31 | Blocked | bob | 415 |",
    "| WEB-2 | Open | carol | 88 |",
    "",
    "Costs are in dollars.",
  ].join("\n");
  const created = await tool(a, "create_page", {
    title: "Release tracker",
    markdown,
    nonce: crypto.randomUUID(),
  });
  const page_id = (created.body ?? created).page_id;
  assert.ok(page_id, JSON.stringify(created));
  for (const page of [a, b]) {
    await page.goto(`${origin}/p/${page_id}`);
    await expect(cell(page, "WEB-2", 1)).toHaveText("Open");
  }
  await expect(a.locator(".pages-table-tools")).toHaveCount(0);

  await caretAtEnd(a, cell(a, "PAY-9", 0));
  await a.keyboard.press("Alt+F10");
  await a.getByRole("button", { name: "Insert", exact: true }).click();
  await a.getByRole("menuitem", { name: "Use column as row key", exact: true }).click();
  for (const page of [a, b]) {
    await expect(page.locator('[data-table-key="true"]')).toHaveText("ID");
    await expect(page.locator(".pages-table-tools")).toHaveCount(1);
  }
  checkpoint("a person keys an inline table and the other tab sees it");

  // The agent reads two rows, not the Page, then holds that revision.
  let read;
  await expect
    .poll(async () => {
      read = await mcp("read_page", { page_id, rows: { where: { Status: "Open" }, limit: 2 } });
      return read.error;
    })
    .toBe(false);
  assert.deepEqual(read.body.table.rows, [
    { ID: "PAY-14", Status: "Open", Owner: "alice", Cost: "1200" },
    { ID: "PAY-9", Status: "Open", Cost: "30" },
  ]);
  assert.equal(read.body.table.matched, 3);
  assert.equal(read.body.blocks, undefined);
  const { node_id } = read.body.table;
  checkpoint("an agent reads matching rows as data");

  await caretAtEnd(a, cell(a, "PAY-14", 2));
  const typing = a.keyboard.type(" and dana, until Friday", { delay: 40 });
  await expect(cell(b, "PAY-14", 2)).toContainText("alice and");
  const writes = [];
  for (const [i, status] of ["In review", "Approved", "Shipped"].entries())
    writes.push(
      await mcp("edit_page", {
        page_id,
        // The first write is at a revision from before the typing began.
        revision: i ? writes[i - 1].body.revision : read.body.revision,
        nonce: crypto.randomUUID(),
        operations: [
          {
            op: "upsert_rows",
            node_id,
            rows: [
              { ID: "PAY-14", Status: status },
              { ID: `NEW-${i}`, Status: "Open", Owner: "agent", Cost: i },
            ],
          },
        ],
      }),
    );
  await typing;
  for (const write of writes) assert.equal(write.error, false, JSON.stringify(write.body));
  assert.equal(writes[0].body.concurrency?.rebased, true);
  for (const page of [a, b]) {
    await expect(cell(page, "PAY-14", 1)).toHaveText("Shipped");
    await expect(cell(page, "PAY-14", 2)).toHaveText("alice and dana, until Friday");
    await expect(table(page).locator("tr")).toHaveCount(8);
  }
  assert.ok(
    await cell(a, "PAY-14", 2).evaluate((element) => element.contains(getSelection().focusNode)),
    "the agent's writes leave the caret where the person is typing",
  );
  checkpoint("an agent upserts a row over MCP while a person types in it, and both survive");

  const stale = await mcp("edit_page", {
    page_id,
    revision: read.body.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "upsert_rows", node_id, rows: [{ ID: "PAY-14", Owner: "erin" }] }],
  });
  assert.equal(stale.error, true);
  assert.equal(stale.body.code, "edit_conflict");
  assert.deepEqual(stale.body.conflicts, [
    { node_id, reason: "cell_changed", key: "PAY-14", column: "Owner" },
  ]);
  checkpoint("an agent can't overwrite a cell a person changed since its read");

  const stored = ["PAY-14", "PAY-9", "PAY-31", "WEB-2", "NEW-0", "NEW-1", "NEW-2"];
  await a.getByLabel("Sort rows by").selectOption({ label: "Cost" });
  await expect
    .poll(() => drawn(a))
    .toEqual(["NEW-0", "NEW-1", "NEW-2", "PAY-9", "WEB-2", "PAY-31", "PAY-14"]);
  await a.getByRole("button", { name: "Sorted ascending" }).click();
  await a.getByLabel("Filter rows").fill("pay");
  await expect.poll(() => drawn(a)).toEqual(["PAY-14", "PAY-31", "PAY-9"]);
  await expect(a.locator(".pages-table-tools")).toContainText("3 of 7 rows");
  assert.deepEqual(await drawn(b), stored);
  await a.mouse.move(0, 0);
  await a.screenshot({ path: `${output}/keyed-table-sorted.png` });
  // Arrow keys follow the rows as drawn, and pass over the ones left out.
  const caretKey = () =>
    a.evaluate(() => {
      const { focusNode } = getSelection();
      const element = focusNode instanceof Element ? focusNode : focusNode?.parentElement;
      return element?.closest("tr")?.cells[0].textContent ?? null;
    });
  await caretAtEnd(a, cell(a, "PAY-14", 2));
  for (const [key, expected] of [
    ["ArrowDown", "PAY-31"],
    ["ArrowDown", "PAY-9"],
    ["ArrowDown", null],
    ["ArrowUp", "PAY-9"],
    ["ArrowUp", "PAY-31"],
    ["ArrowUp", "PAY-14"],
    ["ArrowUp", "ID"],
  ]) {
    await a.keyboard.press(key);
    await expect.poll(caretKey, { message: key }).toBe(expected);
  }
  await caretAtEnd(a, cell(a, "PAY-9", 2));
  await a.keyboard.type("frank");
  await expect(cell(b, "PAY-9", 2)).toHaveText("frank");
  assert.deepEqual(await drawn(b), stored);
  const all = await mcp("read_page", { page_id, rows: {} });
  assert.deepEqual(
    all.body.table.rows.map((entry) => entry.ID),
    stored,
  );
  checkpoint("sort and filter are one tab's view, and a cell stays editable in it");

  await a.getByLabel("Filter rows").fill("");
  await a.getByLabel("Sort rows by").selectOption({ label: "Stored order" });
  await expect.poll(() => drawn(a)).toEqual(stored);
  await caretAtEnd(b, cell(b, "NEW-1", 0));
  await b.keyboard.press("Backspace");
  await b.keyboard.type("0");
  for (const page of [a, b])
    await expect(page.locator('[data-key-problem="duplicate"]')).toHaveCount(2);
  const ambiguous = await mcp("read_page", { page_id, rows: { where: { ID: "NEW-0" } } });
  assert.deepEqual(ambiguous.body.table.duplicate_keys, ["NEW-0"]);
  assert.equal(ambiguous.body.table.rows.length, 2);
  await b.keyboard.press("Backspace");
  await b.keyboard.type("1");
  for (const page of [a, b])
    await expect(page.locator('[data-key-problem="duplicate"]')).toHaveCount(0);
  checkpoint("a repeated key is marked for people and named for agents");

  const remove = async (key) => {
    const { body } = await mcp("read_page", { page_id, rows: {} });
    const operations = [{ op: "delete_rows", node_id, keys: [key] }];
    const request = { page_id, revision: body.revision, nonce: crypto.randomUUID(), operations };
    assert.equal((await mcp("edit_page", request)).error, false);
    await expect(row(b, key)).toHaveCount(0);
  };
  const deleted = b.getByText("Someone deleted the row you were in.", { exact: false });
  await caretAtEnd(b, cell(b, "NEW-1", 2));
  await remove("NEW-0");
  await b.keyboard.type("gina");
  await expect(cell(a, "NEW-1", 2)).toHaveText(/gina$/);
  await expect(deleted).toHaveCount(0);
  const above = await cell(b, "WEB-2", 3).innerText();
  await remove("NEW-1");
  await expect(deleted).toBeVisible();
  await b.keyboard.type("lost");
  await caretAtEnd(b, cell(b, "NEW-2", 2));
  await b.keyboard.type("hugo");
  await expect(cell(a, "NEW-2", 2)).toHaveText(/hugo$/);
  await expect(cell(a, "WEB-2", 3)).toHaveText(above);
  await expect(table(a)).not.toContainText("lost");
  checkpoint("typing stops, and says why, when an agent deletes the row it is in");

  await caretAtEnd(a, a.locator("article wg-content p").first());
  await a.mouse.move(0, 0);
  await a.screenshot({ path: `${output}/keyed-table-desktop.png` });
  await b.setViewportSize({ width: 390, height: 780 });
  await b.reload();
  await expect(b.locator(".pages-table-tools")).toBeVisible();
  await expect(cell(b, "PAY-14", 1)).toHaveText("Shipped");
  await b.waitForTimeout(500);
  await b.screenshot({ path: `${output}/keyed-table-phone.png` });
  assert.ok(
    await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    "the bar fits a phone",
  );
  assert.deepEqual(report.errors, []);
  const invoke = async (operation, args) => {
    const { status, body } = await tool(a, operation, args);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  await invoke("delete_page", { page_id, nonce: crypto.randomUUID() });
  await purgeTrashedFixture(invoke, page_id);
  report.cleaned = true;
  checkpoint("the key and rows survive a reload, and the bar fits a phone");
} catch (error) {
  report.failure = String(error?.stack ?? error);
  await a?.screenshot({ path: `${output}/failure-a.png` }).catch(() => {});
  await b?.screenshot({ path: `${output}/failure-b.png` }).catch(() => {});
  throw error;
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  await browser.close();
}
