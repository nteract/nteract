// A derived source on a real local host and browser: a table and a chart read
// it by source_id, follow its input, say why when it has no result, and never
// download the input. All data is invented.
import {
  localSmokeOrigin,
  launchSmokeBrowser,
  signIn,
  smokeOutput,
  tool,
} from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { Bool, Table, TimestampMillisecond, Utf8, vectorFromArray } from "apache-arrow";
import { purgeTrashedFixture } from "./purge-fixture.mjs";
import { parquetFromTable } from "../test/parquet-fixture.mjs";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN ?? "http://localhost:9894");
const output = await smokeOutput("test-results/derived-sources");
const browser = await launchSmokeBrowser();
const errors = [];
const report = { cleaned: false, errors };
const fetched = new Set();
const page = await signIn(browser, origin, "dev@localhost", {
  viewport: { width: 1280, height: 1000 },
  onError: (error) => errors.push(error.message),
});
const context = page.context();
page.on("request", (request) => {
  const asset = /\/assets\/([0-9a-f]{64})/.exec(request.url());
  if (asset && request.method() === "GET") fetched.add(asset[1]);
});
let pageId;
const call = async (operation, args) => {
  const { status, body } = await tool(page, operation, args);
  assert.ok(status < 300, JSON.stringify(body));
  return body;
};
const edit = async (operations) => {
  const { revision } = await call("read_page", { page_id: pageId, include_content: false });
  const receipt = await call("edit_page", {
    page_id: pageId,
    revision,
    nonce: crypto.randomUUID(),
    operations,
  });
  return receipt.result.edits;
};
const upload = async (bytes) => {
  const response = await context.request.post(`${origin}/api/pages/${pageId}/assets`, {
    data: bytes,
    headers: { "Content-Type": "application/vnd.apache.parquet", Origin: origin },
  });
  assert.ok(response.ok(), await response.text());
  return (await response.json()).asset_id;
};
/** `days` days of 40 runs each; every row names a person nobody derives. */
const runs = (days, column = "pass") => {
  const rows = Array.from({ length: days * 40 }, (_, i) => i);
  return parquetFromTable(
    new Table({
      at: vectorFromArray(
        rows.map((i) => new Date(Date.UTC(2026, 10, 1 + Math.floor(i / 40), 9, i % 40))),
        new TimestampMillisecond("UTC"),
      ),
      person: vectorFromArray(
        rows.map((i) => `invented-${i}@example.com`),
        new Utf8(),
      ),
      [column]: vectorFromArray(
        rows.map((i) => (i * 7) % 10 < 4 + (Math.floor(i / 40) % 6)),
        new Bool(),
      ),
    }),
  );
};
const setRuns = async (bytes, source_revision) => {
  const asset_id = await upload(bytes);
  const [{ derived }] = await edit([
    { op: "set_source", source_id: "runs", asset_id, source_revision },
  ]);
  return { asset_id, derived };
};
try {
  ({ page_id: pageId } = await call("create_page", {
    title: "Derived sources",
    markdown: "Daily pass rate, computed from invented runs.",
    nonce: crypto.randomUUID(),
  }));
  const inputs = [await upload(runs(14))];
  await edit([
    { op: "set_source", source_id: "runs", name: "Runs", asset_id: inputs[0] },
    {
      op: "set_source",
      source_id: "daily",
      name: "Daily pass rate",
      derive: {
        from: "runs",
        every: { column: "at", step: "day" },
        aggregate: [
          { fn: "mean", column: "pass", as: "pass_rate" },
          { fn: "count", as: "runs" },
        ],
        last: 10,
      },
    },
  ]);
  await edit([
    {
      op: "set_view",
      view_id: "trend",
      title: "Pass rate by day",
      media_type: "application/vnd.vegalite.v6+json",
      spec: {
        data: { name: "rows" },
        mark: { type: "line", point: true },
        encoding: {
          x: { field: "at", type: "temporal", title: null },
          y: { field: "pass_rate", type: "quantitative", axis: { format: "%" }, title: null },
        },
      },
      data: { rows: { source_id: "daily" } },
    },
  ]);
  await edit([
    { op: "insert_node", type: "view", attrs: { view_id: "trend" } },
    { op: "insert_node", type: "dataframe", attrs: { binding: { source_id: "daily" } } },
  ]);
  await page.goto(`${origin}/p/${pageId}`);
  const table = page.locator("section.wordgard-dataframe-table");
  const chart = page.locator(".wordgard-view-embed");
  const revision = table.locator("[data-source-revision]");
  await table.scrollIntoViewIfNeeded();
  await expect(revision).toHaveAttribute("data-source-revision", "1", { timeout: 25_000 });
  await expect(table).toContainText("Nov 14, 2026");
  await expect(chart.locator("iframe")).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${output}/drawn-light.png` });

  // A new input redraws both from one write.
  const next = await setRuns(runs(20), "1");
  inputs.push(next.asset_id);
  assert.deepEqual(next.derived, [{ source_id: "daily", source_revision: "2" }]);
  await expect(revision).toHaveAttribute("data-source-revision", "2", { timeout: 30_000 });

  // An input without the column leaves no old rows on screen.
  const broken = await setRuns(runs(20, "passed"), "2");
  inputs.push(broken.asset_id);
  assert.equal(broken.derived[0].problem.code, "missing_column");
  await expect(table).toContainText("There is no pass column", { timeout: 30_000 });
  await expect(table.locator(".sift-table-container")).toHaveCount(0);
  await expect(chart).toContainText('source "daily" has no data', { timeout: 30_000 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: `${output}/problem-dark.png` });
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator(".sources-line").getByRole("button", { name: "Daily pass rate" }).click();
  const panel = page.getByRole("dialog", { name: "Sources", exact: true });
  await expect(panel).toContainText("Derived from");
  await expect(panel).toContainText("This source has no current result.");
  await expect(panel.locator(".source-schema")).toHaveCount(0);
  await page.screenshot({ path: `${output}/problem-panel.png` });
  await panel.getByRole("button", { name: "Close sources panel" }).click();

  const fixed = await setRuns(runs(14), "3");
  assert.deepEqual(fixed.derived, [{ source_id: "daily", source_revision: "3" }]);
  await expect(revision).toHaveAttribute("data-source-revision", "3", { timeout: 30_000 });
  await expect(chart).not.toContainText("has no data");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${output}/drawn-phone.png` });

  // Text and boolean cells, as group keys and as kept rows.
  await edit([
    {
      op: "set_source",
      source_id: "by-result",
      derive: { from: "runs", group_by: ["pass"], aggregate: [{ fn: "count", as: "runs" }] },
    },
    {
      op: "set_source",
      source_id: "recent-by-result",
      derive: {
        from: "runs",
        every: { column: "at", step: "day", last: 7 },
        group_by: ["pass"],
        aggregate: [{ fn: "count", as: "runs" }],
      },
    },
    {
      op: "set_source",
      source_id: "overall",
      derive: { from: "runs", aggregate: [{ fn: "mean", column: "pass", as: "pass_rate" }] },
    },
    {
      op: "set_source",
      source_id: "latest",
      derive: { from: "runs", sort: [{ column: "at", order: "desc" }], first: 5 },
    },
  ]);
  for (const [source_id, rows] of [
    ["by-result", 2],
    ["recent-by-result", 14],
    ["overall", 1],
    ["latest", 5],
  ]) {
    const { source } = await call("read_page", { page_id: pageId, source_id });
    assert.equal(source.derive.problem, undefined);
    assert.equal(source.summary.rows, rows, source_id);
  }

  // The browser drew from the results alone.
  assert.ok(fetched.size >= 2, "the results were downloaded");
  for (const input of inputs) assert.equal(fetched.has(input), false, "an input was downloaded");
  assert.deepEqual(errors, []);
  console.log("PASS derived sources: draw, refresh, problem, recovery, input never downloaded");
} catch (error) {
  report.failure = String(error);
  await page.screenshot({ path: `${output}/failure.png` }).catch(() => {});
  throw error;
} finally {
  try {
    if (pageId) {
      await call("delete_page", { page_id: pageId, nonce: crypto.randomUUID() });
      await purgeTrashedFixture(call, pageId);
    }
    report.cleaned = true;
  } finally {
    await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
    await browser.close();
  }
}
