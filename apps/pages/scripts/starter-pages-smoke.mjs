// Runs on the local OIDC fixture and its disposable celld storage.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { api, launchSmokeBrowser, restartCelld, signIn, smokeEnv, tool } from "./smoke-harness.ts";

const { origin, output } = await smokeEnv({ requireOrigin: true });
const browser = await launchSmokeBrowser();
try {
  const owner = await signIn(browser, origin, "dev@localhost");
  const other = await signIn(browser, origin, "bob@localhost");
  await owner.goto(origin + "/pages");
  const picker = owner.getByRole("region", { name: "Starter Pages" });
  await expect(picker.getByRole("button")).toHaveCount(3);
  await picker.getByRole("link", { name: "connect your agent", exact: true }).click();
  await expect(owner.getByRole("heading", { name: "Connect an agent", exact: true })).toBeVisible();
  await owner.goBack();
  await expect(picker).toBeVisible();
  await owner.getByRole("searchbox", { name: "Search Pages" }).fill("unmatched");
  await expect(owner.getByText("No Pages match “unmatched”.")).toBeVisible();
  await expect(picker).toHaveCount(0);
  await owner.getByRole("searchbox", { name: "Search Pages" }).fill("");
  await expect(picker).toBeVisible();
  await owner.screenshot({ path: output + "/starter-desktop.png" });
  await owner.setViewportSize({ width: 390, height: 844 });
  await owner.screenshot({ path: output + "/starter-narrow.png", fullPage: true });
  await owner.emulateMedia({ colorScheme: "dark" });
  await expect(owner.locator("html")).toHaveClass(/dark/);
  await owner.screenshot({ path: output + "/starter-dark-narrow.png", fullPage: true });
  await owner.setViewportSize({ width: 1280, height: 900 });
  await owner.screenshot({ path: output + "/starter-dark-desktop.png" });
  await owner.emulateMedia({ colorScheme: "light" });
  await picker.getByRole("button", { name: /Dashboard/ }).click();
  await owner.waitForURL(/\/p\//, { timeout: 30000 });
  const id = new URL(owner.url()).pathname.split("/")[2];
  const chart = owner.locator('section.wordgard-view-embed[data-view-id="weekly_activity"]');
  await expect(chart.frameLocator(".pages-chart-canvas iframe").locator("svg")).toContainText(
    "Week 4",
    { timeout: 30000 },
  );
  await expect(owner.locator(".wordgard-dataframe-canvas")).toHaveAttribute(
    "data-source-id",
    "cohorts",
  );
  await owner.screenshot({ path: output + "/starter-dashboard.png" });
  assert.equal((await tool(other, "read_page", { page_id: id })).status, 403);
  const args = { starter: "dashboard", nonce: crypto.randomUUID() };
  const copy = await tool(other, "create_page", args);
  assert.equal(copy.status, 200, JSON.stringify(copy.body));
  assert.notEqual(copy.body.page_id, id);
  assert.deepEqual((await tool(other, "create_page", args)).body, copy.body);
  for (const starter of ["focus", "design"]) {
    const result = await tool(owner, "create_page", { starter, nonce: crypto.randomUUID() });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
  await owner.goto(origin + "/pages");
  await expect(owner.getByText("Focus Page", { exact: true }).first()).toBeVisible();
  await expect(picker).toHaveCount(0);
  await restartCelld({
    vars: {
      PAGES_STARTERS: "design,focus",
      PAGES_STARTER_FOCUS_MARKDOWN: "## My deployment focus",
    },
  });
  assert.deepEqual((await api(owner, "/api/starters")).body, ["design", "focus"]);
  assert.equal(
    (await tool(owner, "create_page", { starter: "dashboard", nonce: crypto.randomUUID() })).status,
    400,
  );
  assert.deepEqual((await tool(other, "create_page", args)).body, copy.body);
  const custom = await tool(other, "create_page", { starter: "focus", nonce: crypto.randomUUID() });
  assert.equal(custom.status, 200, JSON.stringify(custom.body));
  const read = await tool(other, "read_page", { page_id: custom.body.page_id });
  assert.match(read.body.blocks[0].markdown, /My deployment focus/);
  const updated = await tool(other, "edit_page", {
    page_id: copy.body.page_id,
    revision: copy.body.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "insert_markdown", markdown: "My dashboard notes" }],
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  await writeFile(output + "/report.json", JSON.stringify({ cleaned: true }));
} finally {
  await browser.close();
}
