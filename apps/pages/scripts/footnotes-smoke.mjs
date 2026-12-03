// Agent writes a linked note, a human reads and deletes its marker, then undoes.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import {
  api,
  signIn,
  launchSmokeBrowser,
  localSmokeOrigin,
  smokeOutput,
  tool,
} from "./smoke-harness.ts";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN);
const output = await smokeOutput("/tmp/pages-footnotes");
const browser = await launchSmokeBrowser({ isolateNetwork: true });
try {
  const page = await browser.newPage();
  const call = async (name, args) => {
    const result = await tool(page, name, args);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  await page.goto(origin + "/api/auth/login");
  await expect(page.locator(".account-actions")).toBeVisible();

  const { page_id } = await call("create_page", {
    nonce: crypto.randomUUID(),
    title: "Timing notes",
    markdown:
      "# Results\n\nThe warm cache reopened in under a second.[^timing]\n\n[^timing]: Initial timing method.",
  });
  const read = await call("read_page", { page_id });
  const id = read.footnotes[0].note_id;
  await call("edit_page", {
    page_id,
    revision: read.revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "set_footnote",
        note_id: id,
        markdown: "Measured from click to first cell. See [timing method](/llms.txt).",
      },
    ],
  });
  await page.goto(origin + "/p/" + page_id);
  const marker = page.locator("wg-content sup[data-footnote-id]");
  const notes = page.getByRole("region", { name: "Footnotes" });
  const popup = page.getByRole("dialog", { name: "Footnote 1" });
  await expect
    .poll(() => marker.evaluate((el) => getComputedStyle(el, "::after").content))
    .toBe('"1"');
  await marker.click();
  await expect(popup.getByRole("link", { name: "timing method" })).toHaveAttribute(
    "href",
    "/llms.txt",
  );
  await page.screenshot({ path: output + "/desktop.png" });
  await popup.getByRole("button", { name: "Close" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await marker.click();
  await expect(popup).toBeVisible();
  await page.screenshot({ path: output + "/phone.png" });
  await popup.getByRole("button", { name: "Delete reference" }).click();
  await expect(marker).toHaveCount(0);
  await expect(notes).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(marker).toHaveCount(1);
  await expect(notes).toContainText("Measured from click");
  await marker.focus();
  await page.keyboard.press("Enter");
  await expect(popup).toBeVisible();
  await page.keyboard.press("Delete");
  await expect(marker).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(marker).toHaveCount(1);
  await expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  const reader = await signIn(browser, origin, "alice@localhost", {
    viewport: { width: 390, height: 844 },
    contextOptions: { hasTouch: true },
  });
  const accessPath = "/api/access?page=" + page_id;
  const access = await api(page, accessPath);
  const share = await api(page, accessPath, {
    action: "invite",
    email: "alice@localhost",
    role: "viewer",
    expected_revision: access.body.access.revision,
    nonce: crypto.randomUUID(),
  });
  assert.equal(share.status, 200, JSON.stringify(share.body));
  await reader.goto(origin + "/p/" + page_id);
  await reader.getByRole("button", { name: "Footnote 1." }).tap();
  const readOnly = reader.getByRole("dialog", { name: "Footnote 1" });
  await expect(readOnly.getByRole("link", { name: "timing method" })).toBeVisible();
  await expect(readOnly.getByRole("button", { name: "Delete reference" })).toHaveCount(0);
  await reader.screenshot({ path: output + "/reader-phone.png" });
} finally {
  await browser.close();
}
