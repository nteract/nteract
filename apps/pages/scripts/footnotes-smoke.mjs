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
      "# Results\n\nThe warm cache reopened in under a second.[^timing] The next run was faster.\n\n[^timing]: Initial timing method.",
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
  await expect(page.getByRole("heading", { name: "Notes", exact: true })).toHaveCount(0);
  const popup = page.getByRole("dialog", { name: "Footnote 1" });
  await expect
    .poll(() => marker.evaluate((el) => getComputedStyle(el, "::after").content))
    .toBe('"1"');
  await marker.hover();
  await expect(popup).toBeVisible();
  await popup.getByRole("link").hover();
  await page.waitForTimeout(350);
  await expect(popup).toBeVisible();
  await expect(popup.getByRole("button", { name: "Delete reference" })).toHaveCount(0);
  await page.screenshot({ path: output + "/hover.png" });
  await page.mouse.move(1, 1);
  await expect(popup).toBeHidden();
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
  await page.keyboard.press("ControlOrMeta+z");
  await expect(marker).toHaveCount(1);
  await marker.focus();
  await page.keyboard.press("Enter");
  await expect(popup).toBeVisible();
  await expect(popup).toContainText("Measured from click");
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await page.keyboard.press("Delete");
  await expect(marker).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(marker).toHaveCount(1);
  await expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  // Click the blank page with a footnote open: the same gesture should
  // dismiss the preview and put the caret below the last paragraph.
  await marker.click();
  await expect(popup).toBeVisible();
  await page.mouse.click(195, 810);
  await expect(popup).toBeHidden();
  const content = page.locator("wg-content").last();
  await expect(content).toBeFocused();
  await page.keyboard.type("Writing below a footnote.");
  await expect(content.locator("p").last()).toHaveText("Writing below a footnote.");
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
  const card = await readOnly.boundingBox();
  const sentence = reader.locator("wg-content p").filter({ hasText: "warm cache" });
  const line = await sentence.evaluate((p) => {
    const range = document.createRange();
    range.selectNodeContents(p.firstChild);
    return range.getClientRects()[0].toJSON();
  });
  // On a phone the note is a sheet on the bottom edge, clear of its sentence.
  assert.deepEqual([card.x, card.width, Math.round(card.y + card.height)], [0, 390, 844]);
  assert.ok(line.y + line.height <= card.y, JSON.stringify({ line, card }));
  await reader.screenshot({ path: output + "/reader-phone.png" });
  const beforeDismiss = await sentence.boundingBox();
  await reader.getByRole("heading", { name: "Results" }).tap();
  await expect(readOnly).toBeHidden();
  assert.deepEqual(await sentence.boundingBox(), beforeDismiss);
  const readerMarker = reader.getByRole("button", { name: "Footnote 1." });
  await readerMarker.focus();
  await expect(readerMarker).toBeFocused();
  await reader.keyboard.press("Enter");
  await expect(readOnly).toBeVisible();
  await reader.keyboard.press("Escape");
  await expect(readerMarker).toBeFocused();
} finally {
  await browser.close();
}
