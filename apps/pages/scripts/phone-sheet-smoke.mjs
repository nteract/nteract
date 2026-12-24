// On a phone, a link's menu, an equation's preview and a Page link's summary
// open as one bottom sheet, above the keyboard and clear of their own line.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { launchSmokeBrowser, localSmokeOrigin, smokeOutput, tool } from "./smoke-harness.ts";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN);
const output = await smokeOutput("/tmp/pages-phone-sheet");
const browser = await launchSmokeBrowser({ isolateNetwork: true });
const HEIGHT = 667;
const KEYBOARD = 380;
try {
  const context = await browser.newContext({
    viewport: { width: 375, height: HEIGHT },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const call = async (name, args) => {
    const result = await tool(page, name, args);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  await page.goto(origin + "/api/auth/login");
  await expect(page.locator(".account-actions")).toBeVisible();
  const target = await call("create_page", {
    nonce: crypto.randomUUID(),
    title: "Field notes",
    markdown: "# Field notes\n\nWhat the linked Page says first.",
  });
  const filler = Array.from({ length: 12 }, (_, n) => `Line ${n + 1} of the survey.`).join("\n\n");
  const { page_id } = await call("create_page", {
    nonce: crypto.randomUUID(),
    title: "Survey",
    markdown: [
      filler,
      "Read [the manual](https://example.com/manual) first.",
      `Then see [the notes](/p/${target.page_id}) again.`,
      "The area is $a^2$ for a square.",
      filler,
    ].join("\n\n"),
  });
  await page.goto(`${origin}/p/${page_id}`);
  const editor = page.locator("wg-content").first();
  const sheet = page.locator(".phone-sheet");
  // One header row: the switcher, the save status, then Comments, ⋯ and the
  // account at the far end.
  await expect(editor).toBeVisible();
  const row = await page.evaluate(() =>
    [".document-switcher", ".document-status", ".comments-toggle", ".account-actions"].map(
      (selector) => {
        const box = document.querySelector(selector).getBoundingClientRect();
        return { selector, left: box.left, right: box.right, top: box.top, bottom: box.bottom };
      },
    ),
  );
  for (let n = 1; n < row.length; n++)
    assert.ok(row[n].left >= row[n - 1].right - 1, `header order: ${JSON.stringify(row)}`);
  assert.ok(
    row.every((box) => box.top >= 0 && box.bottom <= 48.5),
    `header is one row: ${JSON.stringify(row)}`,
  );
  assert.ok(row[1].left - row[0].right < 8, `status sits by the switcher: ${JSON.stringify(row)}`);
  // Emulation has no software keyboard, so publish what the viewport tracker
  // (visual-viewport.ts) would for one.
  const keyboard = (up) =>
    page.evaluate(
      ([height, visible]) => {
        const root = document.documentElement;
        root.style.setProperty("--vv-height", `${visible}px`);
        root.style.setProperty("--vv-bottom", `${height - visible}px`);
        root.style.setProperty("--vv-keyboard", `${height - visible}px`);
        visualViewport.dispatchEvent(new Event("resize"));
      },
      [HEIGHT, up ? HEIGHT - KEYBOARD : HEIGHT],
    );
  /** The sheet fills the width, sits on `bottom`, and leaves `text` in view. */
  const placed = (text, bottom) =>
    expect
      .poll(async () => {
        const box = await sheet.boundingBox();
        const line = await text.boundingBox();
        return (
          !!box &&
          !!line &&
          box.x === 0 &&
          box.width === 375 &&
          Math.round(box.y + box.height) === bottom &&
          line.y >= 0 &&
          line.y + line.height <= box.y
        );
      })
      .toBe(true);
  const shoot = async (name) => {
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      // Colors cross-fade between schemes.
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${output}/${name}-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: "light" });
  };

  // A web link: its menu, then its address with the keyboard up.
  const manual = editor.getByRole("link", { name: "the manual" });
  await manual.tap();
  await expect(sheet).toHaveAttribute("aria-label", "Link");
  await placed(manual, HEIGHT);
  await shoot("link");
  await sheet.getByRole("button", { name: "Edit link" }).tap();
  await keyboard(true);
  const address = sheet.getByRole("textbox", { name: "Link address" });
  await expect(address).toBeFocused();
  await placed(manual, HEIGHT - KEYBOARD);
  // The header holds its place while the sheet's field has the keyboard.
  await expect(page.locator(".app-header")).toBeVisible();
  await shoot("link-edit");
  await address.fill("https://example.com/guide");
  await sheet.getByRole("button", { name: "Save link" }).tap();
  await expect(sheet).toHaveCount(0);
  await expect(manual).toHaveAttribute("href", "https://example.com/guide");
  await keyboard(false);

  // A link to another Page also shows what it opens.
  const notes = editor.locator(`a[href*="${target.page_id}"]`).first();
  await notes.tap();
  await expect(sheet.locator(".page-link-card-title")).toHaveText("Field notes");
  await placed(notes, HEIGHT);
  await shoot("page-link");
  await sheet.getByRole("button", { name: "Close link menu" }).tap();
  await expect(sheet).toHaveCount(0);

  // An equation: typed in the text, previewed in the sheet, with the two
  // actions a phone keyboard has no keys for.
  const equation = editor.locator(".pages-equation").first();
  const source = page.getByRole("textbox", { name: "LaTeX equation" });
  await equation.tap();
  await expect(source).toBeFocused();
  await keyboard(true);
  await placed(source, HEIGHT - KEYBOARD);
  await shoot("equation");
  await source.fill("b^2");
  await sheet.getByRole("button", { name: "Cancel" }).tap();
  await expect(sheet).toHaveCount(0);
  const markdown = async () => JSON.stringify(await call("read_page", { page_id }));
  await equation.tap();
  await expect(source).toHaveValue("a^2");
  await source.fill("c^2");
  await sheet.getByRole("button", { name: "Done" }).tap();
  await expect(sheet).toHaveCount(0);
  await expect.poll(markdown).toContain("$c^2$");
  await expect(editor).toBeFocused();
  assert.deepEqual(errors, []);
  console.log("PASS link, Page link and equation sheets on a phone");
} finally {
  await browser.close();
}
