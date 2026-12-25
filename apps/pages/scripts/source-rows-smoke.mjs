// Row writes to a keyed source, in two people's tabs and from two agents: the
// editable grid, a chart bound to the same source, and rows over MCP.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import {
  api,
  createMcpClient,
  createStepLogger,
  launchSmokeBrowser,
  signIn,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";
import { STATUS_CHART, csvOf, evalRows } from "./source-rows-fixture.mjs";

const { origin, output, keys } = await smokeEnv({ requireOrigin: true, requireKeys: true });
const browser = await launchSmokeBrowser({ isolateNetwork: true });
const report = { completed: [], errors: [], cleaned: false };
const complete = createStepLogger("Source rows E2E", report);
const people = new Map();
const nonce = () => crypto.randomUUID();
let owner, pageId;

const open = (email) =>
  signIn(browser, origin, email, {
    timeout: 30000,
    onPage: (page) => {
      people.set(email, page);
      page.on("pageerror", (error) => report.errors.push(`${email}: ${error.stack}`));
      page.on("console", (message) => {
        if (message.type() === "error" && !message.text().startsWith("Failed to load resource"))
          report.errors.push(`${email}: ${message.text().slice(0, 500)}`);
      });
    },
  });
const agent = (who, driver) => {
  const call = createMcpClient({ origin, keys, driver });
  return async (operation, args) => {
    const { isError, body } = await call(who, operation, { page_id: pageId, ...args });
    assert.equal(isError, false, JSON.stringify(body));
    return body;
  };
};
const grid = (page) => page.locator("wg-content .keyed-grid");
const cell = (page, key, column) => grid(page).locator(`tr[data-key="${key}"] td`).nth(column);
const bar = (page, status) =>
  page
    .locator("section.wordgard-view-embed figure.pages-chart")
    .frameLocator(".pages-chart-canvas iframe")
    .locator(`path[role='graphics-symbol'][aria-label*="${status}"]`);
const STATUS = 3,
  SCORE = 4;

try {
  owner = await open("dev@localhost");
  const second = await open("bob@localhost");
  const made = await tool(owner, "create_page", {
    title: "Evaluation runs",
    markdown: "Every run we have scored, one row each. Edit a cell or ask an agent to.",
    nonce: nonce(),
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  pageId = made.body.page_id;
  const access = await api(owner, `/api/access?page=${pageId}`);
  const invited = await api(owner, `/api/access?page=${pageId}`, {
    action: "invite",
    email: "bob@localhost",
    role: "editor",
    expected_revision: access.body.access.revision,
    nonce: nonce(),
  });
  assert.equal(invited.status, 200, JSON.stringify(invited.body));
  // The second account claims its invitation by opening the Page.
  await second.goto(`${origin}/p/${pageId}`);
  await expect(second.locator("wg-content").first()).toBeVisible({ timeout: 20000 });

  const first = agent("owner", "Agent one");
  const other = agent("viewer", "Agent two");
  const { revision } = await first("read_page", {});
  const edit = (who, operations) => who("edit_page", { revision, nonce: nonce(), operations });
  const [created] = (
    await edit(first, [
      {
        op: "set_source",
        source_id: "runs",
        name: "Runs",
        text: csvOf(evalRows(336, 12)),
        media_type: "text/csv",
        key: "run_id",
      },
    ])
  ).result.edits;
  assert.equal(created.key, "run_id");
  // Finding a number JSON.parse rounds needs its source text, which the
  // Worker's own V8 has to give.
  const lossy = await tool(owner, "edit_page", {
    page_id: pageId,
    revision,
    nonce: nonce(),
    operations: [
      {
        op: "set_source",
        source_id: "lossy",
        text: '[{"id":"a","n":9007199254740993}]',
        media_type: "application/json",
        key: "id",
      },
    ],
  });
  assert.deepEqual([lossy.status, lossy.body.code], [400, "invalid_rows"]);
  await edit(first, [
    {
      op: "set_view",
      view_id: "by_status",
      title: "Runs by status",
      media_type: "application/vnd.vegalite.v6+json",
      spec: STATUS_CHART,
      data: { runs: { source_id: "runs" } },
    },
  ]);
  for (const [type, attrs] of [
    ["view", { view_id: "by_status" }],
    ["dataframe", { binding: { source_id: "runs" }, media_type: "text/csv" }],
  ]) {
    const now = (await first("read_page", {})).revision;
    await first("edit_page", {
      revision: now,
      nonce: nonce(),
      operations: [{ op: "insert_node", type, attrs }],
    });
  }
  await owner.goto(`${origin}/p/${pageId}`);
  for (const page of [owner, second]) {
    await expect(grid(page)).toContainText("336 rows", { timeout: 30000 });
    await expect(bar(page, "queued")).toHaveAttribute("aria-label", /56/, { timeout: 30000 });
  }
  complete("A keyed CSV source draws as the editable grid beside a chart of it, in two tabs");

  const key = "run-00001";
  await cell(owner, key, STATUS).click();
  await owner.keyboard.press("ControlOrMeta+a");
  await owner.keyboard.type("queued");
  await owner.keyboard.press("Tab");
  // Tab moves on to the next cell, open for typing.
  await expect(cell(owner, key, SCORE).locator("textarea")).toBeFocused();
  await owner.keyboard.press("Escape");
  await expect(cell(second, key, STATUS)).toHaveText("queued", { timeout: 15000 });
  for (const page of [owner, second])
    await expect(bar(page, "queued")).toHaveAttribute("aria-label", /57/, { timeout: 15000 });
  await expect(cell(owner, key, STATUS)).toHaveText("queued");
  complete("A cell edited in one tab reaches the other, and both charts, without a reload");

  // Ten writes from two agents at once. None names a source revision.
  const written = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      edit(index % 2 ? first : other, [
        {
          op: "upsert_rows",
          source_id: "runs",
          rows: [{ run_id: `agent-${index}`, status: "paused", score: index / 10 }],
        },
      ]),
    ),
  );
  const revisions = written.map((receipt) => Number(receipt.result.edits[0].source_revision));
  assert.equal(new Set(revisions).size, 10, `revisions ${revisions}`);
  const read = await other("read_page", {
    source_id: "runs",
    rows: { where: { status: "paused" }, columns: ["score"] },
  });
  assert.equal(read.source.matched, 10);
  assert.deepEqual(
    read.source.rows.map((row) => row.run_id).sort(),
    Array.from({ length: 10 }, (_, index) => `agent-${index}`),
  );
  for (const page of [owner, second]) {
    await expect(grid(page)).toContainText("346 rows", { timeout: 15000 });
    await expect(bar(page, "paused")).toHaveAttribute("aria-label", /10/, { timeout: 15000 });
  }
  complete("Two agents upsert different rows at the same time over MCP and every row lands");

  // An agent changes a cell while a person has another one open.
  await cell(owner, "run-00002", STATUS).click();
  await edit(other, [
    { op: "patch_rows", source_id: "runs", rows: [{ run_id: key, status: "failed" }] },
  ]);
  await expect(cell(owner, key, STATUS)).toHaveText("failed", { timeout: 15000 });
  await expect(cell(owner, "run-00002", STATUS).locator("textarea")).toBeFocused();
  await owner.keyboard.press("Escape");
  complete("An agent's write draws around the cell a person has open");

  // The open cell leaves the drawn rows: its row is deleted, or scrolled away.
  await cell(owner, "run-00005", STATUS).click();
  await owner.keyboard.type("x");
  await edit(other, [{ op: "delete_rows", source_id: "runs", keys: ["run-00005"] }]);
  await expect(grid(owner)).toContainText("removed while it was open", { timeout: 15000 });
  await edit(other, [
    { op: "upsert_rows", source_id: "runs", rows: [{ run_id: "run-00005", status: "paused" }] },
  ]);
  await expect(grid(second)).toContainText("346 rows", { timeout: 15000 });
  const scroll = (top) =>
    grid(owner)
      .locator(".keyed-grid-scroll")
      .evaluate((element, y) => (element.scrollTop = y), top);
  await scroll(0);
  await cell(owner, "run-00003", STATUS).click();
  await owner.keyboard.press("ControlOrMeta+a");
  await owner.keyboard.type("scrolled");
  await scroll(6000);
  await expect(cell(second, "run-00003", STATUS)).toHaveText("scrolled", { timeout: 15000 });
  // Tab still reaches a cell when the active one isn't drawn.
  await expect(grid(owner).locator('td[tabindex="0"]')).toHaveCount(1);
  // Delete acts only on a row in view, so a filter that hides the row stops it.
  await scroll(0);
  await cell(owner, "run-00003", 0).click();
  const remove = grid(owner).getByRole("button", { name: "Delete row" });
  await expect(remove).toBeEnabled();
  // Just past either edge, the row is still drawn but nobody sees it.
  await scroll(12 * 37);
  await expect(remove).toBeDisabled();
  await scroll(0);
  await expect(remove).toBeEnabled();
  await cell(owner, "run-00022", 0).click();
  await expect(remove).toBeEnabled();
  await scroll(0);
  await expect(remove).toBeDisabled();
  await grid(owner).getByLabel("Filter rows").fill("run-00300");
  await expect(remove).toBeDisabled();
  await cell(owner, "run-00300", 1).click();
  // Tab on the last cell keeps the edit on screen and the focus in the grid.
  const last = cell(
    owner,
    "run-00300",
    (await cell(owner, "run-00300", 0).locator("xpath=../td").count()) - 1,
  );
  await last.click();
  await owner.keyboard.press("ControlOrMeta+a");
  await owner.keyboard.type("step-9");
  await owner.keyboard.press("Tab");
  await expect(last).toHaveText("step-9");
  await expect(last).toBeFocused();
  await grid(owner).getByLabel("Filter rows").fill("");
  complete("A cell that leaves the table while open keeps its edit, or says why it can't");

  // The new file fails to download twice; the grid asks again on its own.
  let failures = 2;
  await second.route(/\/assets\//, (route) =>
    failures-- > 0 ? route.fulfill({ status: 503, body: "" }) : route.continue(),
  );
  await edit(other, [
    { op: "patch_rows", source_id: "runs", rows: [{ run_id: "run-00003", status: "again" }] },
  ]);
  await expect(cell(second, "run-00003", STATUS)).toHaveText("again", { timeout: 20000 });
  assert.ok(failures < 0, "the download was retried");
  await second.unroute(/\/assets\//);
  complete("A tab that can't download a new file tries again");

  await cell(owner, key, SCORE).click();
  await owner.keyboard.type("high");
  await owner.keyboard.press("Enter");
  await expect(grid(owner)).toContainText("score takes a number");
  await owner.keyboard.press("ControlOrMeta+a");
  await owner.keyboard.type("0.91");
  await owner.keyboard.press("Enter");
  await expect(cell(second, key, SCORE)).toHaveText("0.91", { timeout: 15000 });
  await grid(owner).getByRole("button", { name: "Add row" }).click();
  await owner.keyboard.type("by-hand");
  await owner.keyboard.press("Enter");
  await expect(grid(second)).toContainText("347 rows", { timeout: 15000 });
  await grid(owner).getByLabel("Filter rows").fill("by-hand");
  await cell(owner, "by-hand", 0).click();
  await grid(owner).getByRole("button", { name: "Delete row" }).click();
  await expect(grid(second)).toContainText("346 rows", { timeout: 15000 });
  await grid(owner).getByLabel("Filter rows").fill("");
  complete("A wrong type is refused in place; a row is added and deleted by hand");

  await owner.setViewportSize({ width: 1280, height: 1000 });
  await grid(owner).scrollIntoViewIfNeeded();
  await owner.screenshot({ path: `${output}/source-rows-desktop.png` });
  await owner.setViewportSize({ width: 390, height: 844 });
  await grid(owner).scrollIntoViewIfNeeded();
  await expect(grid(owner)).toBeVisible();
  const overflow = await owner.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(overflow <= 0, `the phone page scrolls sideways by ${overflow}px`);
  await owner.screenshot({ path: `${output}/source-rows-phone.png` });
  assert.deepEqual(report.errors, []);
  complete("Desktop and phone screenshots, with no page errors");
} catch (error) {
  report.failure = error.stack || error.message;
  for (const [name, page] of people)
    await page
      .screenshot({ path: `${output}/failure-${name.replaceAll(/[^a-z0-9]/g, "-")}.png` })
      .catch(() => {});
  throw error;
} finally {
  report.cleaned = true;
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  await browser.close();
}
