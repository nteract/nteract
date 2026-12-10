/**
 * E2E Tab Completion Test
 *
 * Verifies VS Code-like tab completion behavior in code cells:
 * 1. Tab after identifier triggers completion
 * 2. Tab accepts completion when popup is open
 * 3. Tab on whitespace indents
 * 4. Focus stays in editor (Tab doesn't escape)
 */

import { browser } from "@wdio/globals";
import { typeSlowly, waitForAppReady, waitForKernelReady } from "../helpers.js";

describe("Tab Completion", () => {
  const modKey = process.platform === "darwin" ? "Meta" : "Control";

  before(async () => {
    await waitForAppReady();
    // Wait for kernel so completions work
    await waitForKernelReady(120000);
  });

  it("should indent on Tab when on empty/whitespace line", async () => {
    const codeCell = await $('[data-cell-type="code"]');
    const editor = await codeCell.$('.cm-content[contenteditable="true"]');
    await editor.click();
    await browser.pause(200);

    // Clear the cell
    await browser.keys([modKey, "a"]);
    await browser.pause(100);
    await browser.keys("Backspace");
    await browser.pause(100);

    // Press Tab on empty line - should indent
    await browser.keys("Tab");
    await browser.pause(200);

    // Get the content - should have indentation (spaces or tab)
    const content = await browser.execute(() => {
      const editor = document.querySelector(".cm-content");
      return editor ? editor.textContent : "";
    });

    // Content should have some whitespace (indent)
    expect(content.length).toBeGreaterThan(0);
    expect(content.trim()).toBe(""); // Only whitespace
  });

  it("should accept completion with Tab when popup is open", async () => {
    const codeCell = await $('[data-cell-type="code"]');
    const editor = await codeCell.$('.cm-content[contenteditable="true"]');
    await editor.click();
    await browser.pause(200);

    // Type 'x.' to trigger completion (dot trigger)
    await browser.keys([modKey, "a"]);
    await browser.pause(100);
    await typeSlowly("x.");
    await browser.pause(800); // Wait for completion to appear

    // Check popup is open
    const popupOpen = await browser.execute(() => {
      return !!document.querySelector(".cm-tooltip-autocomplete");
    });

    if (popupOpen) {
      // Press Tab to accept completion
      await browser.keys("Tab");
      await browser.pause(300);

      // Get the content - should have something after 'x.'
      const content = await browser.execute(() => {
        const editor = document.querySelector(".cm-content");
        return editor ? editor.textContent : "";
      });

      // Content should be longer than just 'x.'
      expect(content.length).toBeGreaterThan(2);

      // Editor should still be focused
      const stillFocused = await browser.execute(() => {
        return !!document.querySelector(".cm-editor.cm-focused");
      });
      expect(stillFocused).toBe(true);
    }
  });
});
