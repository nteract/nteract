// Real local OIDC and two browser contexts; all documents are disposable local fixtures.
import { smokeOutput, localSmokeOrigin, launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { purgeTrashedFixture } from "./purge-fixture.mjs";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN || "http://localhost:9895");
const output = await smokeOutput("/tmp/pages-editable-tables-browser");
const browser = await launchSmokeBrowser();
const errors = [];
const report = { origin, completed: [], errors, fixtures: [] };
let stage = "boot",
  a,
  b;
const source = `| Name | Status | Notes |
| :--- | :---: | ---: |
| Pages | **Ready** | Shared writing |
| Notebook | Testing | [Guide](/llms.txt) and \`code\` |`;
const content = (page) => page.locator("wg-content");
const table = (page) => content(page).locator("table").first();
const rows = (page) => table(page).locator("tr");
const cell = (page, row, column) => rows(page).nth(row).locator("th,td").nth(column);
const saved = (page) =>
  expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible({ timeout: 20000 });
// A collapsed caret hides contextual formatting. Alt+F10 pins the full dock
// (Undo, lists, table options) and moves focus into it on the next frame; the
// editor selection stays. Wait for that focus so it cannot land mid-interaction.
async function showFormatting(page) {
  await page.keyboard.press("Alt+F10");
  await expect(page.locator("#page-formatting .rich-toolbar.is-pinned")).toBeVisible();
  await expect(page.locator("#page-formatting .rich-toolbar :focus")).toHaveCount(1);
}
function checkpoint() {
  report.completed.push(stage);
  console.log("PASS " + stage);
}
async function call(page, operation, args) {
  return page.evaluate(
    async ({ operation, args }) => {
      const response = await fetch("/api/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Pages-Driver": "Editable table fixture" },
        body: JSON.stringify({ operation, arguments: args }),
      });
      const body = await response.json();
      if (!response.ok) throw Error(JSON.stringify(body));
      return body;
    },
    { operation, args },
  );
}
async function selectCell(page, row, column, collapse = false) {
  await content(page).first().focus();
  const target = cell(page, row, column);
  await target.scrollIntoViewIfNeeded();
  const text = await target.innerText();
  await target.evaluate((element, collapse) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    if (collapse) range.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }, collapse);
  await expect
    .poll(() => page.evaluate(() => getSelection().toString()))
    .toBe(collapse ? "" : text);
  // Browser selectionchange is asynchronous; Wordgard must see it before input.
  await page.waitForTimeout(50);
}
async function dragCells(from, to, count) {
  const start = await from.boundingBox();
  const end = await to.boundingBox();
  assert.ok(start && end);
  await a.mouse.move(start.x + 8, start.y + start.height / 2);
  await a.mouse.down();
  await a.mouse.move(end.x + 8, end.y + end.height / 2, { steps: 12 });
  await a.mouse.up();
  await expect(table(a).locator(".wg-selected-cell")).toHaveCount(count);
}
async function commentOnCells(body, count) {
  await expect(table(a).locator(".wg-selected-cell")).toHaveCount(count);
  await a.getByRole("button", { name: "Comment on selection", exact: true }).click();
  await expect(table(a).locator(".comment-draft-passage")).toHaveCount(count);
  const dialog = a.getByRole("dialog", { name: "Comment on selection", exact: true });
  await dialog
    .getByRole("textbox", { name: "Comment on selection", exact: true })
    .pressSequentially(body);
  await dialog.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}
async function action(page, name) {
  await showFormatting(page);
  await page.getByRole("button", { name: "Table options", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}
async function create(markdown, title) {
  const fixture = await call(a, "create_page", {
    title,
    markdown,
    nonce: crypto.randomUUID(),
  });
  report.fixtures.push(fixture.page_id);
  for (const page of [a, b]) {
    await page.goto(origin + "/p/" + fixture.page_id);
    await expect(content(page).first()).toBeVisible();
    await saved(page);
  }
  return fixture;
}
async function shape(page, rowCount, columnCount) {
  await expect(rows(page)).toHaveCount(rowCount);
  for (let row = 0; row < rowCount; row++) {
    await expect(rows(page).nth(row).locator("th,td")).toHaveCount(columnCount);
    await expect(
      rows(page)
        .nth(row)
        .locator(
          row === 0
            ? '[role="columnheader"][data-table-header="true"]'
            : '[role="cell"][data-table-header="false"]',
        ),
    ).toHaveCount(columnCount);
  }
}
try {
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  [a, b] = await Promise.all(contexts.map((context) => context.newPage()));
  for (const page of [a, b]) {
    page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
    await page.goto(origin + "/api/auth/login");
    await expect(page.locator(".account-actions")).toBeVisible();
    assert.equal(
      await page.evaluate(async () => (await (await fetch("/api/auth/session")).json()).canWrite),
      true,
    );
  }

  stage = "cell rectangle uses both corners, including an empty cell, across peers and agent reads";
  const grid = await create(
    "| Task | Owner | Status |\n| --- | --- | --- |\n| Billing | Jo | Ready |\n| Search | Mo | |",
    "Cell discussion",
  );
  await dragCells(cell(a, 2, 2), cell(a, 1, 1), 4);
  await commentOnCells("Check owners and status", 4);
  await expect(table(b).locator(".comment-passage")).toHaveCount(4);
  await expect(cell(b, 2, 2)).toHaveClass(/comment-passage/);
  await expect(cell(b, 2, 0)).not.toHaveClass(/comment-passage/);
  const listed = await call(b, "list_page_comments", { page_id: grid.page_id });
  const pick = listed.comments[0].selectionContext;
  assert.equal(pick.text, "Jo | Ready\nMo | (empty)");
  assert.deepEqual(pick.table.headers, ["Task", "Owner", "Status"]);
  assert.deepEqual(
    pick.table.rows.map((row) => row.cells[0]),
    ["Billing", "Search"],
  );
  await b.reload();
  await expect(table(b).locator(".comment-passage")).toHaveCount(4);
  await b.getByRole("button", { name: "Comments", exact: true }).click();
  await expect(b.locator(".thread-row-chip")).toHaveText("Jo | Ready / Mo | (empty)");
  await b.locator(".thread-row").first().click();
  const excerpt = b.locator(".thread-passage .passage-table");
  await expect(excerpt.locator("tr")).toHaveCount(3);
  await expect(excerpt.locator('[data-table-header="true"]')).toHaveText([
    "Task",
    "Owner",
    "Status",
  ]);
  await expect(excerpt.locator("tr > :first-child")).toHaveText(["Task", "Billing", "Search"]);
  await expect(excerpt.locator(".copy-passage-active")).toHaveText(["Jo", "Ready", "Mo", ""]);
  await expect(excerpt.locator("[data-comment-thread], [contenteditable]")).toHaveCount(0);
  await expect(b.locator(".thread-passage-text")).toHaveCount(0);
  await b.locator(".thread-passage-jump").click();
  await expect(table(b).locator(".comment-passage-active")).toHaveCount(4);
  await b.screenshot({ path: output + "/cell-comment.png" });
  await b.getByRole("button", { name: "Close comments", exact: true }).click();
  checkpoint();

  stage = "one far-right cell previews its own row and Jump reveals the column";
  const middle = Array.from({ length: 17 }, (_, i) => `Q${i + 1}`);
  const header = ["Task", ...middle, "Owner", "Status"];
  const line = (values) => "| " + values.join(" | ") + " |";
  await create(
    [
      line(header),
      line(header.map(() => "---")),
      ...Array.from({ length: 12 }, (_, i) =>
        line([`Task ${i + 1}`, ...middle.map(() => "10"), "Mo", "Review"]),
      ),
    ].join("\n"),
    "Launch tracker",
  );
  const lastCell = cell(a, 12, 19);
  await lastCell.scrollIntoViewIfNeeded();
  // Drag across two cells and shift back to a single whole-cell selection.
  await dragCells(lastCell, cell(a, 12, 18), 2);
  await a.keyboard.press("Shift+ArrowRight");
  await expect(lastCell).toHaveClass(/wg-selected-cell/);
  await commentOnCells("Is this ready to ship?", 1);
  const destination = cell(b, 12, 19);
  await expect(destination).toHaveClass(/comment-passage/);
  await b.getByRole("button", { name: "Comments", exact: true }).click();
  await b.locator(".thread-row").first().click();
  await expect(excerpt.locator("th, td")).toHaveText([
    "Task",
    "Owner",
    "Status",
    "Task 12",
    "Mo",
    "Review",
  ]);
  await expect(excerpt.locator(".copy-passage-active")).toHaveText("Review");
  await expect(excerpt.locator("caption")).toHaveText("3 of 20 columns");
  await destination.evaluate((td) => {
    td.closest(".pages-table-scroll").scrollLeft = 0;
  });
  await expect(destination).not.toBeInViewport();
  await b.locator(".thread-passage-jump").click();
  await expect(destination).toBeInViewport();
  await b.getByRole("button", { name: "Close comments", exact: true }).click();
  checkpoint();

  stage = "the highlighted word in a long cell stays visible in a cropped table excerpt";
  const wide = await create(
    "| Task | Area | Priority | Owner | Notes |\n| --- | --- | --- | --- | --- |\n" +
      "| Search | Web | High | Mo | After we finish the index rollout and check the logs, request a **review** of search quality. |",
    "Search rollout",
  );
  const snapshot = await call(a, "read_page", { page_id: wide.page_id });
  await call(a, "manage_page_comment", {
    page_id: wide.page_id,
    revision: snapshot.revision,
    nonce: crypto.randomUUID(),
    action: "add",
    node_id: snapshot.outline.entries[0].node_id,
    selected_text: "review",
    body: "Who should do this?",
  });
  await expect(table(b).locator(".comment-passage")).toHaveText("review");
  await b.getByRole("button", { name: "Comments", exact: true }).click();
  await b.locator(".thread-row").first().click();
  await expect(excerpt.locator("strong .copy-passage-active")).toBeInViewport({ ratio: 0.9 });
  await expect(excerpt.locator("caption")).toHaveText("3 of 5 columns");
  await b.screenshot({ path: output + "/word-comment.png" });
  await b.getByRole("button", { name: "Close comments", exact: true }).click();
  checkpoint();

  stage = "Markdown imports as editable native cells in both peers";
  const fixture = await create(source, "Pages, together");
  for (const page of [a, b]) {
    await shape(page, 3, 3);
    await expect(cell(page, 1, 1).locator("strong")).toHaveText("Ready");
    await expect(cell(page, 2, 2).locator("a")).toHaveText("Guide");
    await expect(cell(page, 2, 2).locator("code")).toHaveText("code");
    // Wordgard marks the layout-only colgroup non-editable.
    const cells = table(page).locator("th, td");
    assert.equal(
      await cells.evaluateAll((nodes) => nodes.every((node) => node.isContentEditable)),
      true,
    );
    await expect(cells.locator('[contenteditable="false"]')).toHaveCount(0);
    await expect(page.locator("[data-pages-opaque]")).toHaveCount(0);
    for (const row of [0, 1, 2]) {
      assert.equal(
        await cell(page, row, 1).evaluate((el) => getComputedStyle(el).textAlign),
        "center",
      );
      assert.equal(
        await cell(page, row, 2).evaluate((el) => getComputedStyle(el).textAlign),
        "right",
      );
    }
  }
  checkpoint();

  stage = "two peers edit different cells and format shared text";
  const block = content(a).locator(".pages-table-block").first();
  const maximize = block.getByRole("button", { name: "Maximize table" });
  const close = block.getByRole("button", { name: "Close expanded table" });
  await selectCell(a, 1, 0);
  await block.hover();
  await maximize.click();
  await expect(close).toBeVisible();
  await expect(block.locator(".pages-wide-toggle")).toBeHidden();
  await expect(b.locator("[data-table-expanded]")).toHaveCount(0);
  await selectCell(b, 2, 1);
  await Promise.all([a.keyboard.insertText("Pages A"), b.keyboard.insertText("Reviewed B")]);
  for (const page of [a, b]) {
    await expect(cell(page, 1, 0)).toHaveText("Pages A");
    await expect(cell(page, 2, 1)).toHaveText("Reviewed B");
  }
  await expect(close).toBeVisible();
  await expect(a.getByRole("button", { name: "Table options" })).toBeVisible();
  await expect(block).toHaveCSS("position", "fixed");
  await expect(a.locator(".wordgard-caret-layer .peer-caret")).toHaveCount(1);
  await a.screenshot({ path: output + "/table-expanded.png" });
  checkpoint();
  stage = "expanded table text color syncs and resets independently of highlighting";
  const colors = a.getByRole("button", { name: "Text color and highlight" });
  const green = (page) => cell(page, 1, 1).locator('[data-text-color="green"]');
  async function chooseColor(name) {
    await selectCell(a, 1, 1);
    await colors.click();
    const option = a.getByRole("menuitemradio", { name, exact: true });
    await expect(option).toBeVisible();
    if (name === "Green text") await a.screenshot({ path: output + "/table-colors.png" });
    await option.click();
  }
  await selectCell(a, 1, 1);
  await colors.click();
  await expect(a.getByRole("menuitemradio", { name: "Default text color" })).toBeFocused();
  await a.keyboard.press("ArrowRight");
  await expect(a.getByRole("menuitemradio", { name: "Red text", exact: true })).toBeFocused();
  await a.keyboard.press("ArrowDown");
  await expect(a.getByRole("menuitemradio", { name: "Light red text" })).toBeFocused();
  await a.keyboard.press("ArrowUp");
  await expect(a.getByRole("menuitemradio", { name: "Red text", exact: true })).toBeFocused();
  await a.keyboard.press("Shift+Tab");
  await expect(colors).toHaveAttribute("aria-expanded", "false");
  await expect(close).toBeVisible();
  await colors.click();
  await expect(a.getByRole("menuitemradio", { name: "Default text color" })).toBeFocused();
  await a.keyboard.press("ArrowDown");
  await expect(a.getByRole("menuitemradio", { name: "No highlight" })).toBeFocused();
  await a.keyboard.press("Escape");
  await expect(colors).toBeFocused();
  await expect(close).toBeVisible();
  await chooseColor("Green text");
  await expect(green(b)).toHaveText("Ready");
  await chooseColor("Yellow highlight");
  await expect(cell(b, 1, 1).locator("mark")).toHaveText("Ready");
  await expect(green(b)).toHaveText("Ready");
  await chooseColor("Light green text");
  await expect(green(b)).toHaveAttribute("data-variant", "light");
  await chooseColor("Green text");
  await expect(green(b)).not.toHaveAttribute("data-variant", "light");
  await chooseColor("Light red text");
  const lightRed = cell(b, 1, 1).locator('[data-text-color="red"][data-variant="light"]');
  await expect(lightRed).toHaveText("Ready");
  await chooseColor("Red highlight");
  await expect(cell(b, 1, 1).locator('mark[data-highlight="red"]')).toHaveText("Ready");
  await expect(lightRed).toHaveText("Ready");
  await chooseColor("Light gray text");
  const muted = cell(b, 1, 1).locator('[data-text-color="gray"][data-variant="light"]');
  await expect(muted).toHaveText("Ready");
  await expect(cell(b, 1, 1).locator("mark")).toHaveText("Ready");
  await chooseColor("Default text color");
  await expect(muted).toHaveCount(0);
  await expect(green(b)).toHaveCount(0);
  await expect(cell(b, 1, 1).locator("mark")).toHaveText("Ready");
  await chooseColor("No highlight");
  await expect(cell(b, 1, 1).locator("mark")).toHaveCount(0);
  await expect(cell(b, 1, 1).locator("strong")).toHaveText("Ready");
  checkpoint();
  stage = "expanded table layout adapts to notices and restores editing on Escape";
  // The status stack can grow after opening, e.g. a reconnect notice.
  await a.locator(".status-stack").evaluate((stack) => {
    const notice = document.createElement("div");
    notice.id = "test-strip";
    notice.style.height = "58px";
    stack.append(notice);
  });
  await expect
    .poll(() =>
      a.evaluate(
        () =>
          document
            .querySelector("[data-table-expanded] .pages-table-scroll")
            .getBoundingClientRect().top >=
          document.querySelector(".status-stack").getBoundingClientRect().bottom,
      ),
    )
    .toBe(true);
  await a.locator("#test-strip").evaluate((el) => el.remove());
  await a.keyboard.press("Escape");
  await expect(close).toHaveCount(0);
  await selectCell(a, 1, 0);
  await a.keyboard.press("ControlOrMeta+b");
  await expect(cell(b, 1, 0).locator("strong")).toHaveText("Pages A");
  await saved(a);
  await saved(b);
  checkpoint();

  stage = "comment on selected cell text retains the correct passage";
  await selectCell(a, 1, 0);
  await block.hover();
  await maximize.click();
  await expect(close).toBeVisible();
  await a.getByRole("button", { name: "Comment on selection", exact: true }).click();
  await expect(close).toHaveCount(0);
  const popover = a.getByRole("dialog", { name: "Comment on selection", exact: true });
  await expect(a.locator(".comment-draft-passage")).toHaveText("Pages A");
  await popover
    .getByRole("textbox", { name: "Comment on selection", exact: true })
    .pressSequentially("Discuss this cell together.");
  await popover.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(popover).toHaveCount(0);
  await expect(b.locator(".comment-passage")).toHaveText("Pages A");
  await b.getByRole("button", { name: "Comments", exact: true }).click();
  await expect(b.locator(".thread-row-chip")).toHaveText("Pages A");
  await b.locator(".thread-row").first().click();
  await expect(b.locator(".thread-view .message")).toContainText("Discuss this cell together.");
  // A text passage keeps its marks and only the containing row, with headers.
  await expect(excerpt.locator("tr")).toHaveCount(2);
  await expect(excerpt.locator('[data-table-header="true"]')).toHaveText([
    "Name",
    "Status",
    "Notes",
  ]);
  await expect(
    b.locator(".thread-passage .passage-snippet strong .copy-passage-active"),
  ).toHaveText("Pages A");
  await expect(b.locator(".thread-passage-text")).toHaveCount(0);
  await b.locator(".thread-passage-jump").click();
  await expect(b.locator(".comment-passage-active")).toHaveText("Pages A");
  await b.getByRole("button", { name: "Close comments", exact: true }).click();
  checkpoint();

  stage = "insert a column, edit it, and delete it across peers";
  await selectCell(a, 1, 0, true);
  await block.hover();
  await maximize.click();
  await a.getByRole("button", { name: "Table options", exact: true }).click();
  await a.getByRole("menuitem", { name: "Insert column right" }).click();
  for (const page of [a, b]) await shape(page, 3, 4);
  await close.click();
  await expect(close).toHaveCount(0);
  await selectCell(a, 1, 1, true);
  await a.keyboard.insertText("Collaborate");
  await expect(cell(b, 1, 1)).toHaveText("Collaborate");
  await selectCell(a, 1, 1, true);
  await action(a, "Delete column");
  for (const page of [a, b]) {
    await shape(page, 3, 3);
    await expect(cell(page, 1, 0)).toHaveText("Pages A");
    await expect(cell(page, 1, 1)).toHaveText("Ready");
    await expect(table(page)).not.toContainText("Collaborate");
  }
  checkpoint();

  stage = "first-row insertion and undo retain header and body content";
  await selectCell(a, 0, 0, true);
  await action(a, "Insert row above");
  for (const page of [a, b]) await shape(page, 4, 3);
  await showFormatting(a);
  await a.getByRole("button", { name: "Undo", exact: true }).click();
  for (const page of [a, b]) {
    await shape(page, 3, 3);
    await expect(cell(page, 0, 0)).toHaveText("Name");
    await expect(cell(page, 1, 0)).toHaveText("Pages A");
  }
  checkpoint();

  stage = "deleting the first row promotes presentation without changing retained cells";
  await selectCell(a, 0, 0, true);
  await action(a, "Delete row");
  for (const page of [a, b]) {
    await shape(page, 2, 3);
    await expect(cell(page, 0, 0).locator("strong")).toHaveText("Pages A");
    await expect(cell(page, 1, 0)).toHaveText("Notebook");
  }
  await showFormatting(a);
  await a.getByRole("button", { name: "Undo", exact: true }).click();
  for (const page of [a, b]) {
    await shape(page, 3, 3);
    await expect(cell(page, 0, 0)).toHaveText("Name");
    await expect(cell(page, 1, 0).locator("strong")).toHaveText("Pages A");
  }
  checkpoint();

  stage = "insert, edit, and delete a body row";
  await selectCell(a, 1, 0, true);
  await action(a, "Insert row below");
  for (const page of [a, b]) await shape(page, 4, 3);
  await selectCell(a, 2, 0, true);
  await a.keyboard.insertText("New row");
  await expect(cell(b, 2, 0)).toHaveText("New row");
  await action(a, "Delete row");
  for (const page of [a, b]) {
    await shape(page, 3, 3);
    await expect(cell(page, 2, 0)).toHaveText("Notebook");
  }
  checkpoint();

  stage = "agent patch edits native cell text without replacing other cells";
  await saved(a);
  let current = await call(a, "read_page", { page_id: fixture.page_id });
  const tableBlock = current.blocks.find((block) => block.markdown.includes("Pages A"));
  const tableEntry = current.outline.entries.find((entry) => entry.type === "table");
  assert.ok(tableBlock, "read_page exports the table Markdown");
  assert.ok(tableEntry, "read_page outline includes the table");
  assert.match(tableBlock.markdown, /\*\*Pages A\*\*/);
  assert.match(tableBlock.markdown, /Reviewed B/);
  await call(a, "edit_page", {
    page_id: fixture.page_id,
    revision: current.revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "replace_match",
        node_id: tableEntry.node_id,
        match_text: "Reviewed B",
        replacement: "Agent reviewed",
      },
    ],
  });
  for (const page of [a, b]) {
    await expect(cell(page, 2, 1)).toHaveText("Agent reviewed");
    await expect(cell(page, 1, 0).locator("strong")).toHaveText("Pages A");
  }
  checkpoint();

  stage = "Tab from the final cell creates an editable row";
  await selectCell(a, 2, 2, true);
  await a.keyboard.press("Tab");
  for (const page of [a, b]) await shape(page, 4, 3);
  await a.keyboard.insertText("Tab-created row");
  await expect(cell(b, 3, 0)).toHaveText("Tab-created row");
  await saved(a);
  checkpoint();

  stage = "multiline cell content exports and synchronizes";
  await selectCell(a, 3, 1, true);
  await a.keyboard.insertText(
    "A shared view stays readable as people and agents refine the document together.",
  );
  await a.keyboard.press("Shift+Enter");
  await a.keyboard.insertText("A second line stays in the same cell.");
  await expect(cell(b, 3, 1)).toContainText("A second line stays in the same cell.");
  await expect(cell(b, 3, 1).locator("br")).toHaveCount(1);
  await saved(a);
  current = await call(a, "read_page", { page_id: fixture.page_id });
  assert.match(
    current.blocks.find((block) => block.markdown.includes("Pages A")).markdown,
    /together\.<br>A second line/,
  );
  checkpoint();

  stage = "reload and narrow viewport retain native tables";
  await a.reload();
  await shape(a, 4, 3);
  await expect(cell(a, 1, 0).locator("strong")).toHaveText("Pages A");
  await expect(cell(a, 2, 1)).toHaveText("Agent reviewed");
  await expect(cell(a, 3, 0)).toHaveText("Tab-created row");
  await expect(cell(a, 3, 1).locator("br")).toHaveCount(1);
  await expect(cell(a, 3, 1)).toContainText("A second line stays in the same cell.");
  await a.setViewportSize({ width: 1280, height: 900 });
  await selectCell(a, 1, 0, true);
  await showFormatting(a);
  await a.getByRole("button", { name: "Table options", exact: true }).click();
  await expect(a.getByRole("menu", { name: "Table options", exact: true })).toBeVisible();
  await expect(a.getByRole("menuitem", { name: "Insert row above", exact: true })).toBeFocused();
  await saved(a);
  await a.screenshot({ path: output + "/editable-table-menu.png", fullPage: true });
  await a.keyboard.press("Escape");
  await expect(a.getByRole("menu", { name: "Table options", exact: true })).toHaveCount(0);
  await a.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await a.evaluate(() => document.documentElement.scrollWidth > innerWidth),
    false,
    "table does not overflow the mobile page",
  );
  await a.screenshot({ path: output + "/editable-table-mobile.png", fullPage: true });
  await expect(block.locator(".pages-wide-toggle")).toBeHidden();
  await maximize.click();
  await expect(close).toBeVisible();
  await expect(a.getByRole("button", { name: "Table options" })).toBeVisible();
  assert.ok(
    await block.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const first = el.querySelector("th, td").getBoundingClientRect();
      return (
        rect.width === innerWidth &&
        rect.height === innerHeight &&
        !!document.elementFromPoint(first.left + 12, first.top + 12)?.closest("th, td")
      );
    }),
    "the expanded table fills the window and the toolbar clears the cells",
  );
  await a.screenshot({ path: output + "/table-expanded-mobile.png" });
  await close.click();
  await expect(maximize).toBeVisible();
  await maximize.click();
  await expect(close).toBeVisible();
  await a.goBack();
  await expect(maximize).toBeVisible();
  checkpoint();

  stage = "read-only table controls and typing (frontend fixture, not authorization proof)";
  const readerContext = await browser.newContext({
    storageState: await contexts[0].storageState(),
  });
  const reader = await readerContext.newPage();
  reader.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  await reader.route(/\/api\/(auth\/session|connect)(\?|$)/, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, canWrite: false } });
  });
  await reader.goto(origin + "/p/" + fixture.page_id);
  await expect(content(reader).first()).toHaveAttribute("contenteditable", "false");
  await shape(reader, 4, 3);
  await table(reader).hover();
  await reader.getByRole("button", { name: "Maximize table" }).click();
  await expect(reader.getByRole("button", { name: "Close expanded table" })).toBeVisible();
  await expect(
    reader
      .getByRole("button", { name: /^(Table options|Insert table)$/ })
      .and(reader.locator(":enabled")),
  ).toHaveCount(0);
  const before = await call(a, "read_page", { page_id: fixture.page_id });
  await cell(reader, 2, 0).dblclick({ position: { x: 22, y: 18 } });
  await expect(reader.locator("[data-table-expanded]")).toHaveCount(1);
  await reader.keyboard.type("must not edit");
  await expect(table(reader)).not.toContainText("must not edit");
  const after = await call(a, "read_page", { page_id: fixture.page_id });
  assert.deepEqual(after.revision, before.revision);
  await readerContext.close();
  checkpoint();

  stage = "touch readers can maximize before focusing a cell, then edit above the mobile bar";
  const touch = await browser.newContext({
    storageState: await contexts[0].storageState(),
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    colorScheme: "dark",
  });
  const phone = await touch.newPage();
  phone.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  await phone.goto(origin + "/p/" + fixture.page_id);
  await phone.getByRole("button", { name: "Maximize table" }).tap();
  const phoneClose = phone.getByRole("button", { name: "Close expanded table" });
  await expect(phoneClose).toBeFocused();
  await expect(phone.locator(".mobile-bar")).toHaveCount(0);
  await cell(phone, 2, 0).tap();
  await expect(phone.locator(".mobile-bar")).toBeVisible();
  await phone.keyboard.press("End");
  await phone.getByRole("button", { name: "More formatting" }).tap();
  const colorItem = phone.getByRole("menuitem", { name: "Text color and highlight" });
  await colorItem.focus();
  await phone.keyboard.press("Enter");
  await expect(phone.getByRole("menuitemradio", { name: "Default text color" })).toBeFocused();
  await phone.keyboard.press("Escape");
  await expect(colorItem).toBeFocused();
  await phone.keyboard.press("Escape");
  await expect(phone.getByRole("button", { name: "More formatting" })).toBeFocused();
  await cell(phone, 2, 0).tap();
  await phone.keyboard.press("End");
  await phone.getByRole("button", { name: "More formatting" }).tap();
  await colorItem.tap();
  await phone.screenshot({ path: output + "/table-colors-touch.png" });
  const primaryGreen = phone.getByRole("menuitemradio", { name: "Green text", exact: true });
  const softGreen = phone.getByRole("menuitemradio", { name: "Light green text" });
  const top = await primaryGreen.boundingBox();
  const bottom = await softGreen.boundingBox();
  await expect(softGreen).toBeInViewport({ ratio: 1 });
  if (!top || !bottom || top.x !== bottom.x || top.y >= bottom.y)
    throw Error("Green swatches must line up vertically");
  const mutedOption = phone.getByRole("menuitemradio", { name: "Light gray text" });
  await expect(mutedOption).toBeInViewport({ ratio: 1 });
  await mutedOption.tap();
  await phone.keyboard.insertText(" preview");
  await expect(cell(b, 2, 0).locator('[data-text-color="gray"][data-variant="light"]')).toHaveText(
    "preview",
  );
  await expect(cell(phone, 2, 0)).toHaveText("Notebook preview");
  await expect(cell(b, 2, 0)).toHaveText("Notebook preview");
  await expect(phoneClose).toBeVisible();
  await phone.screenshot({ path: output + "/table-expanded-touch.png" });
  await phoneClose.tap();
  await expect(phoneClose).toHaveCount(0);
  await touch.close();
  checkpoint();

  stage = "insert a table through the toolbar";
  await a.setViewportSize({ width: 1280, height: 900 });
  await block.hover();
  await maximize.click();
  await expect(close).toBeVisible();
  current = await call(a, "read_page", { page_id: fixture.page_id, include_content: false });
  const entries = current.outline.entries;
  assert.ok(entries.length >= 1, JSON.stringify(entries));
  await call(a, "edit_page", {
    page_id: fixture.page_id,
    revision: current.revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "replace_nodes",
        node_id: entries[0].node_id,
        ...(entries.length > 1 && { through_node_id: entries.at(-1).node_id }),
        markdown: "A place to write.",
      },
    ],
  });
  for (const page of [a, b]) {
    await expect(table(page)).toHaveCount(0);
    await expect(content(page).first()).toHaveText("A place to write.");
  }
  await expect(a.locator("[data-table-expanded]")).toHaveCount(0);
  await content(a).first().click();
  await a.keyboard.press("ControlOrMeta+End");
  await a.keyboard.press("Enter");
  await showFormatting(a);
  await a.getByRole("button", { name: "Insert table", exact: true }).click();
  // The dialog focuses Columns on its next frame; type only after that lands.
  await expect(a.getByLabel("Columns", { exact: true })).toBeFocused();
  await a.getByLabel("Columns", { exact: true }).fill("");
  await expect(a.getByLabel("Columns", { exact: true })).toHaveValue("");
  await a.getByLabel("Columns", { exact: true }).fill("3");
  await a.keyboard.press("Tab");
  await expect(a.getByRole("dialog", { name: "Insert table", exact: true })).toBeVisible();
  await expect(a.getByLabel("Rows", { exact: true })).toBeFocused();
  await a.getByLabel("Rows", { exact: true }).fill("");
  await expect(a.getByLabel("Rows", { exact: true })).toHaveValue("");
  await a.getByLabel("Rows", { exact: true }).fill("2");
  await a.getByRole("button", { name: "Insert table", exact: true }).last().click();
  for (const page of [a, b]) await shape(page, 2, 3);
  await selectCell(a, 0, 0, true);
  await a.keyboard.insertText("First heading");
  await expect(cell(b, 0, 0)).toHaveText("First heading");
  await saved(a);
  checkpoint();

  stage = "HTML table paste retains cell alignment through sync and reload";
  await selectCell(a, 1, 0, true);
  await content(a)
    .first()
    .evaluate((element) => {
      const data = new DataTransfer();
      data.setData(
        "text/html",
        '<table><tbody><tr><td style="text-align: right">Pasted right</td><td style="text-align: center">Pasted center</td></tr></tbody></table>',
      );
      data.setData("text/plain", "Pasted right\tPasted center");
      // Exercise the actual paste handler without touching the host clipboard.
      element.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
  for (const page of [a, b]) {
    await shape(page, 2, 3);
    await expect(cell(page, 1, 0)).toHaveText("Pasted right");
    await expect(cell(page, 1, 1)).toHaveText("Pasted center");
    assert.equal(await cell(page, 1, 0).evaluate((el) => getComputedStyle(el).textAlign), "right");
    assert.equal(await cell(page, 1, 1).evaluate((el) => getComputedStyle(el).textAlign), "center");
  }
  await saved(a);
  await a.reload();
  await expect(cell(a, 1, 0)).toHaveText("Pasted right");
  assert.equal(await cell(a, 1, 0).evaluate((el) => getComputedStyle(el).textAlign), "right");
  checkpoint();

  stage = "wide-candidate tables default to fit and widen borderlessly via the hover toggle";
  const denseSource = [
    "| Priority | Status / PR | Action Item | Repo / Surface | Owner | Details |",
    "| --- | --- | --- | --- | --- | --- |",
    '| **P0** | <mark data-color="green">Merged (3 PRs)</mark> | **Fix username/identity normalization & WorkOS display names** | `Kilo-Org/cloud` + `nteract/nteract` | Kyle | Shipped across nteract#5647, cloud#14597, and cloud#14598 with end-to-end verification |',
    '| **P1** | <mark data-color="yellow">PR open (#5649)</mark> | **Auto-generated Table of Contents (TOC) projection + Follow Mode** | `nteract/nteract` (`apps/pages`) | Kyle | Implements auto-generated TOC outline, visual thumbnails, presence avatars, and Follow Mode |',
  ].join("\n");
  await a.setViewportSize({ width: 1400, height: 900 });
  const observation =
    "Visitors paused at the junction to compare the trail map with the paper guide. Both arrows were visible but the distance markers were hard to read in bright light.";
  const nextVisit =
    "Move the sign closer to the junction and ask the next group to describe how they chose the accessible route.";
  const longSource = [
    "| Site | Region | Observations | Follow-up | Lead | Change |",
    "| --- | --- | --- | --- | --- | --- |",
    ...Array.from(
      { length: 120 },
      (_, i) =>
        `| Site ${i + 1} | East | ${observation} ${i % 4 === 0 ? observation : ""} | ${nextVisit} | Alex | ${i % 2 ? '<span data-text-color="red">−4%</span>' : '<span data-text-color="green">+12%</span>'} |`,
    ),
  ].join("\n");
  await create(`${denseSource}\n\nField notes\n\n${longSource}`, "Dense table fit default");
  const denseBlock = content(a).locator(".pages-table-block").first();
  const denseScroll = denseBlock.locator(":scope > .pages-table-scroll");
  await expect(denseBlock).toHaveAttribute("data-table-prefers-wide", "true");
  await expect(denseBlock).not.toHaveAttribute("data-wide");
  const fitWidth = await denseBlock.evaluate((el) => el.getBoundingClientRect().width);
  await denseBlock.hover();
  const wideToggle = denseBlock.locator(":scope > .pages-table-actions > .pages-wide-toggle");
  await expect(wideToggle).toBeVisible();
  await expect(wideToggle).toHaveAttribute("aria-pressed", "false");
  await wideToggle.click();
  await expect(denseBlock).toHaveAttribute("data-wide", "true");
  await expect(wideToggle).toHaveAttribute("aria-pressed", "true");
  await expect(denseBlock).not.toHaveAttribute("data-scrollable");
  const wideBox = await denseBlock.evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(wideBox > fitWidth + 50, `expected widened table (${wideBox}) > fit (${fitWidth})`);
  const scrollChrome = await denseScroll.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      borderLeftWidth: s.borderLeftWidth,
      borderRightWidth: s.borderRightWidth,
      borderTopWidth: s.borderTopWidth,
      borderBottomWidth: s.borderBottomWidth,
      borderTopLeftRadius: s.borderTopLeftRadius,
    };
  });
  assert.deepEqual(scrollChrome, {
    borderLeftWidth: "0px",
    borderRightWidth: "0px",
    borderTopWidth: "1px",
    borderBottomWidth: "1px",
    borderTopLeftRadius: "0px",
  });
  checkpoint();

  stage = "maximize a second table independently and follow Tab down its own scroller";
  const long = content(a).locator(".pages-table-block").nth(1);
  await long.locator("th, td").first().hover();
  await long.getByRole("button", { name: "Maximize table" }).click();
  await expect(long).toHaveAttribute("data-table-expanded", "true");
  await expect(long).toHaveCSS("width", "1400px");
  await expect(denseBlock).not.toHaveAttribute("data-table-expanded");
  await expect(long.locator('[data-text-color="green"]')).toHaveCount(60);
  await expect(long.locator('[data-text-color="red"]')).toHaveCount(60);
  const deep = long.locator("tr").nth(75).locator("td").nth(2);
  await deep.click();
  await a.keyboard.press("End");
  await a.keyboard.insertText(" Checked.");
  await expect(deep).toContainText("Checked.");
  await expect(long.locator("tr").first().locator("th, td").first()).toBeInViewport();
  await a.screenshot({ path: output + "/table-expanded-long.png" });
  await a.keyboard.press("Escape");
  await expect(deep).toBeInViewport();
  await deep.hover();
  await expect(long.getByRole("button", { name: "Maximize table" })).toBeInViewport();
  await long.getByRole("button", { name: "Maximize table" }).click();
  await expect(deep).toBeInViewport();
  // A pinned label covers a body caret, but only while the cell is underneath.
  const peerCell = content(b)
    .locator(".pages-table-block")
    .nth(1)
    .locator("tr")
    .nth(75)
    .locator("td")
    .nth(1);
  await peerCell.click();
  const peerCaret = a.locator(".wordgard-caret-layer .peer-caret");
  await expect(peerCaret).toHaveCount(1);
  const delta = await peerCaret.evaluate((el) => {
    const scroll = document.querySelector("[data-table-expanded] .pages-table-scroll");
    const delta = el.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 10;
    scroll.scrollTop += delta;
    return delta;
  });
  await expect(peerCaret).toHaveCount(0);
  await long.locator(".pages-table-scroll").evaluate((el, dy) => (el.scrollTop -= dy), delta);
  await expect(peerCaret).toHaveCount(1);
  await long.locator("tr").last().locator("td").nth(4).click();
  await a.keyboard.press("Tab");
  await a.keyboard.press("Tab");
  await expect(long.locator("tr")).toHaveCount(122);
  await expect(long.locator("tr").last()).toBeInViewport();
  await long.getByRole("button", { name: "Close expanded table" }).click();
  await expect(long).not.toHaveAttribute("data-table-expanded");
  await expect(wideToggle).toHaveAttribute("aria-pressed", "true");
  await denseBlock.hover();
  await wideToggle.click();
  await expect(denseBlock).not.toHaveAttribute("data-wide");
  await expect(wideToggle).toHaveAttribute("aria-pressed", "false");
  checkpoint();

  stage = "keep the visible row on Back after reading further down a maximized table";
  await b.setViewportSize({ width: 390, height: 844 });
  const narrow = content(b).locator(".pages-table-block").nth(1);
  const rowAt = (index) => narrow.locator("tr").nth(index);
  await rowAt(45).evaluate((row) => row.scrollIntoView({ block: "center" }));
  const narrowMax = narrow.getByRole("button", { name: "Maximize table" });
  await expect(narrowMax).toBeInViewport();
  await narrowMax.click();
  await expect(rowAt(45)).toBeInViewport();
  await rowAt(90).evaluate((row) => row.scrollIntoView({ block: "center" }));
  await expect(rowAt(90)).toBeInViewport();
  await b.screenshot({ path: output + "/table-expanded-long-mobile.png" });
  await b.goBack();
  await expect(narrowMax).toBeInViewport();
  await expect(rowAt(90)).toBeInViewport();
  await expect.poll(() => b.evaluate(() => history.scrollRestoration)).toBe("auto");
  checkpoint();

  for (const page of [a, b]) await expect(page.locator(".app > .error")).toHaveCount(0);
  assert.deepEqual(errors, [], "no unhandled browser errors");
  report.result = "pass";
} catch (error) {
  report.result = "fail";
  report.stage = stage;
  report.failure = String(error.stack ?? error);
  report.focus =
    a &&
    (await a
      .evaluate(() => ({
        tag: document.activeElement?.tagName,
        label: document.activeElement?.getAttribute("aria-label"),
        text: document.activeElement?.textContent?.slice(0, 120),
      }))
      .catch(() => null));
  for (const [name, page] of [
    ["a", a],
    ["b", b],
  ])
    if (page) {
      await page
        .screenshot({ path: output + "/failure-" + name + ".png", fullPage: true })
        .catch(() => {});
      await writeFile(output + "/failure-" + name + ".html", await page.content()).catch(() => {});
    }
  console.error("FAIL " + stage + "\n" + report.failure);
  process.exitCode = 1;
} finally {
  // Delete only this run's scratch pages, including on failure. Screenshots and
  // the report retain diagnostics without exhausting the local account quota.
  report.cleanedUp = true;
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
        () => ({
          nonce: crypto.randomUUID(),
        }),
      );
    } catch (error) {
      report.cleanedUp = false;
      report.cleanupError = String(error);
      process.exitCode = 1;
    }
  }
  await writeFile(output + "/report.json", JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
