import { expect } from "@playwright/test";

// The caller supplies a real comment-only session and the text of a paragraph.
export async function mobileCommentWalkthrough(page, paragraph, phrase) {
  const prose = page.locator("article wg-content").first();
  await expect(prose).toHaveAttribute("contenteditable", "false");
  const comment = page.getByRole("button", { name: "Comment", exact: true });
  const panel = page.locator("#page-comments");
  const sheet = page.getByRole("dialog", { name: "Comment on selection", exact: true });
  const cancel = page.getByRole("button", { name: "Cancel", exact: true });
  const target = prose.getByRole("button", { name: paragraph, exact: true });

  // The document listener runs after React handles the tap, before a deferred
  // focus could hide a broken iOS keyboard activation.
  async function openWithKeyboard(trigger) {
    await page.evaluate(() => {
      document.addEventListener(
        "click",
        () => {
          document.documentElement.dataset.tapFocusedComposer = String(
            document.activeElement?.matches('#comment-popover [role="textbox"]'),
          );
        },
        { once: true },
      );
      delete document.documentElement.dataset.tapFocusedComposer;
    });
    await trigger.tap();
    await expect(page.locator("html")).toHaveAttribute("data-tap-focused-composer", "true");
  }

  const selectPhrase = (value = phrase) =>
    prose
      .locator("p")
      .filter({ hasText: paragraph })
      .evaluate((p, phrase) => {
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const start = node.textContent.indexOf(phrase);
          if (start < 0) continue;
          document.getSelection().setBaseAndExtent(node, start + phrase.length, node, start);
          return;
        }
        throw Error("Missing phrase in paragraph");
      }, value);

  await comment.tap();
  await expect(target).toBeVisible();
  await cancel.tap();
  await expect(target).toHaveCount(0);

  await page.getByRole("button", { name: "Comments", exact: true }).tap();
  await panel.getByRole("button", { name: "New comment" }).tap();
  await target.tap();
  await expect(sheet.locator("blockquote")).toHaveText(paragraph);
  await expect(sheet.getByRole("textbox")).toBeFocused();
  const message = "Phone review " + crypto.randomUUID().slice(0, 8);
  await sheet.getByRole("textbox").fill(message);
  await page.locator(".app-header").tap({ position: { x: 1, y: 1 } });
  await expect(sheet).toHaveCount(0);
  await selectPhrase();
  await page.getByRole("button", { name: "Resume draft" }).tap();
  await expect(sheet.locator("blockquote")).toHaveText(paragraph);
  await expect(sheet.getByRole("textbox")).toHaveText(message);
  await expect(sheet.getByRole("textbox")).toBeFocused();
  await page.locator(".app-header").tap({ position: { x: 1, y: 1 } });
  await selectPhrase();
  await openWithKeyboard(page.getByRole("button", { name: "Comment on selected text" }));
  await expect(sheet.locator("blockquote")).toHaveText(phrase);
  await expect(sheet.getByRole("textbox")).toHaveText(message);
  await page.locator(".app-header").tap({ position: { x: 1, y: 1 } });
  await page.getByRole("button", { name: "Comments", exact: true }).tap();
  await openWithKeyboard(panel.getByRole("button", { name: "Continue", exact: true }));
  await sheet.getByRole("button", { name: "Comment", exact: true }).tap();
  await expect(sheet).toHaveCount(0);
  await expect(prose.locator("[data-comment-thread]").first()).toBeVisible();

  // Exercise the selected-words shortcut with a backwards native range.
  // Playwright cannot drag iOS's system selection handles.
  await selectPhrase(" ");
  const inline = page.getByRole("button", { name: "Comment on selected text" });
  await expect(inline).toBeHidden();
  await selectPhrase();
  await expect(inline).toBeVisible();
  await openWithKeyboard(inline);
  await expect(sheet.locator("blockquote")).toHaveText(phrase);
  await cancel.tap();
  await page.getByRole("button", { name: "Comments", exact: true }).tap();
  await panel.locator(".thread-row").filter({ hasText: message }).tap();
  await panel.getByRole("button", { name: "Reply", exact: true }).tap();
  await panel.getByRole("textbox", { name: "Reply" }).fill("Thanks for checking.");
  await panel.getByRole("button", { name: "Send", exact: true }).tap();
  await expect(panel.getByRole("textbox", { name: "Reply" })).toHaveCount(0);
  await expect(panel.getByText("Thanks for checking.", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Close comments" }).tap();
  await expect(comment).toBeVisible();
}
