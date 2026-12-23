// Real local OIDC, two independent browser contexts, and disposable Page fixtures.
import { smokeOutput, localSmokeOrigin, launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { purgeTrashedFixture } from "./purge-fixture.mjs";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN || "http://localhost:9895");
const output = await smokeOutput("/tmp/pages-task-lists-browser");
const browser = await launchSmokeBrowser();
const errors = [];
const report = { origin, completed: [], errors, fixtures: [] };
let stage = "boot",
  a,
  b;
const content = (page) => page.locator("wg-content");
const tasks = (page) => content(page).locator(".wordgard-task-item");
const checkbox = (page, text) => tasks(page).filter({ hasText: text }).getByRole("checkbox");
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
const checkpoint = (name) => {
  report.completed.push(name);
  console.log("PASS " + name);
};
const markdown = (page) => page.blocks.map((block) => block.markdown).join("\n\n");
// Keep the exact nonce and payload for a fixture retry, including its driver.
// No nonce is silently regenerated after an uncertain mutation.
const requestsByPage = new WeakMap();
async function call(page, operation, args = {}) {
  if (args.nonce) {
    let requests = requestsByPage.get(page);
    if (!requests) requestsByPage.set(page, (requests = new Map()));
    const requestKey = JSON.stringify([operation, args.nonce]);
    const fingerprint = JSON.stringify(args);
    let request = requests.get(requestKey);
    if (!request) {
      request = { fingerprint, args: structuredClone(args) };
      requests.set(requestKey, request);
    }
    assert.equal(request.fingerprint, fingerprint, "fixture retry preserves its original payload");
    args = request.args;
  }
  return rawCall(page, operation, args);
}
async function rawCall(page, operation, args) {
  return page.evaluate(
    async ({ operation, args }) => {
      const response = await fetch("/api/tools", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Pages-Driver": "Wordgard browser fixture",
        },
        body: JSON.stringify({ operation, arguments: args }),
      });
      const body = await response.json();
      if (!response.ok) throw Error(JSON.stringify(body));
      return body;
    },
    { operation, args },
  );
}
async function selectText(page, text, collapse = false, block = 0) {
  const editor = content(page).nth(block);
  await editor.focus();
  await editor.evaluate(
    (el, { text, collapse }) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          return node.parentElement.closest(
            ".peer-caret,.wordgard-widget,.wordgard-diagram-actions,select,button",
          )
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT;
        },
      });
      const nodes = [];
      let joined = "",
        node;
      while ((node = walker.nextNode())) {
        nodes.push({ node, start: joined.length });
        joined += node.textContent;
      }
      const start = joined.indexOf(text);
      if (start < 0) throw Error("Missing selection text: " + text + "; found " + joined);
      const at = (offset, startBoundary = false) => {
        const entry = nodes.find(
          ({ node, start }) =>
            offset >= start &&
            (startBoundary
              ? offset < start + node.textContent.length
              : offset <= start + node.textContent.length),
        );
        if (!entry) throw Error("Missing selection offset " + offset);
        return [entry.node, offset - entry.start];
      };
      const range = document.createRange();
      // At adjacent text-node boundaries, start in the following node so a
      // paragraph separator is not accidentally included in the passage.
      range.setStart(...at(start, true));
      range.setEnd(...at(start + text.length));
      if (collapse) range.collapse(false);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    },
    { text, collapse },
  );
  await expect
    .poll(() => page.evaluate(() => getSelection().toString()))
    .toBe(collapse ? "" : text);
  // Let the editor observe the browser's asynchronous selectionchange event.
  await page.waitForTimeout(50);
}
async function create(source, title) {
  const result = await call(a, "create_page", {
    title,
    markdown: source,
    nonce: crypto.randomUUID(),
  });
  report.fixtures.push(result.page_id);
  for (const page of [a, b]) {
    await page.goto(origin + "/p/" + result.page_id);
    // The first open in each browser loads the editor cold.
    await expect(content(page).first()).toBeVisible({ timeout: 20000 });
    await saved(page);
  }
  return result;
}
try {
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  [a, b] = await Promise.all(contexts.map((context) => context.newPage()));
  for (const page of [a, b]) {
    page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
    await page.goto(origin + "/api/auth/login");
    await expect(page.locator(".account-actions")).toBeVisible();
  }

  stage = "Markdown import renders native checked and unchecked tasks in two peers";
  const imported = await create(
    "A plan we can work through together.\n\n- [ ] Write the plan\n- [ ] Review with a colleague\n- [x] Share the draft\n\nKeep this note as prose.",
    "A shared checklist",
  );
  for (const page of [a, b]) {
    await expect(tasks(page)).toHaveCount(3);
    await expect(checkbox(page, "Write the plan")).not.toBeChecked();
    await expect(checkbox(page, "Share the draft")).toBeChecked();
  }
  checkpoint(stage);

  stage = "click and keyboard Space sync checked state, and checkbox keeps keyboard focus";
  await checkbox(a, "Write the plan").click();
  for (const page of [a, b]) await expect(checkbox(page, "Write the plan")).toBeChecked();
  await expect(checkbox(a, "Write the plan")).toBeFocused();
  await a.keyboard.press("Space");
  for (const page of [a, b]) await expect(checkbox(page, "Write the plan")).not.toBeChecked();
  await expect(checkbox(a, "Write the plan")).toBeFocused();
  await saved(a);
  checkpoint(stage);

  stage = "Tab in a checked task label nests it, survives reload, and Shift+Tab restores siblings";
  const nestedTask = (page) =>
    content(page).locator("li li").filter({ hasText: "Share the draft" });
  const checkNesting = async (page) => {
    await expect(nestedTask(page)).toHaveCount(1);
    await expect(nestedTask(page).getByRole("checkbox")).toBeChecked();
    await expect(nestedTask(page).locator("xpath=ancestor::li[1]")).toContainText(
      "Review with a colleague",
    );
  };
  await selectText(a, "Share the draft", true);
  await a.keyboard.press("Tab");
  await expect(content(a)).toBeFocused();
  for (const page of [a, b]) await checkNesting(page);
  await saved(a);
  await a.reload();
  await checkNesting(a);
  await selectText(a, "Share the draft", true);
  await a.keyboard.press("Shift+Tab");
  for (const page of [a, b]) {
    await expect(nestedTask(page)).toHaveCount(0);
    await expect(checkbox(page, "Share the draft")).toBeChecked();
  }
  await saved(a);
  await a.reload();
  await expect(checkbox(a, "Share the draft")).toBeChecked();
  await expect(nestedTask(a)).toHaveCount(0);
  await checkbox(a, "Write the plan").focus();
  await a.keyboard.press("Tab");
  await expect(checkbox(a, "Review with a colleague")).toBeFocused();
  checkpoint(stage);

  stage = "simultaneous checkbox and prose edits converge, and undo retains peer text";
  await selectText(b, "Write the plan", true);
  await Promise.all([checkbox(a, "Write the plan").click(), b.keyboard.insertText(" together")]);
  for (const page of [a, b]) {
    await expect(checkbox(page, "Write the plan together")).toBeChecked();
    await expect(content(page)).toContainText("Write the plan together");
  }
  await showFormatting(a);
  await a.getByRole("button", { name: "Undo", exact: true }).click();
  for (const page of [a, b]) {
    await expect(checkbox(page, "Write the plan together")).not.toBeChecked();
    await expect(content(page)).toContainText("Write the plan together");
  }
  await saved(a);
  checkpoint(stage);

  stage = "toolbar converts prose to tasks and back with accurate pressed state";
  await selectText(a, "Keep this note as prose.");
  await showFormatting(a);
  // Task list is in the Format menu, which closes on a pick.
  const formatButton = a.getByRole("button", { name: /text style$/ });
  const taskItem = a.getByRole("menuitemcheckbox", { name: "Task list", exact: true });
  await formatButton.click();
  await expect(taskItem).toHaveAttribute("aria-checked", "false");
  await taskItem.click();
  await formatButton.click();
  await expect(taskItem).toHaveAttribute("aria-checked", "true");
  for (const page of [a, b])
    await expect(checkbox(page, "Keep this note as prose.")).not.toBeChecked();
  await taskItem.click();
  for (const page of [a, b]) await expect(tasks(page)).toHaveCount(3);
  await formatButton.click();
  await expect(taskItem).toHaveAttribute("aria-checked", "false");
  await a.keyboard.press("Escape");
  checkpoint(stage);

  stage = "Enter after checked task starts unchecked; empty Enter exits the checklist";
  await selectText(a, "Share the draft", true);
  await a.keyboard.press("Enter");
  for (const page of [a, b]) await expect(tasks(page)).toHaveCount(4);
  await expect(tasks(a).nth(3).getByRole("checkbox")).not.toBeChecked();
  await a.keyboard.press("Enter");
  for (const page of [a, b]) await expect(tasks(page)).toHaveCount(3);
  await a.keyboard.insertText("We are ready for the next step.");
  for (const page of [a, b])
    await expect(content(page)).toContainText("We are ready for the next step.");
  await expect(tasks(a).filter({ hasText: "We are ready" })).toHaveCount(0);
  await saved(a);
  checkpoint(stage);

  stage = "agent Markdown projection and reload retain task states";
  let current = await call(a, "read_page", { page_id: imported.page_id });
  assert.match(markdown(current), /- \[ \] Write the plan together/);
  assert.match(markdown(current), /- \[x\] Share the draft/);
  await a.reload();
  await saved(a);
  await expect(checkbox(a, "Write the plan together")).not.toBeChecked();
  await expect(checkbox(a, "Share the draft")).toBeChecked();
  await a.screenshot({ path: output + "/task-lists-desktop.png", fullPage: true });
  checkpoint(stage);

  stage = "mobile touch targets and layout at 390px";
  const mobileContext = await browser.newContext({
    storageState: await contexts[0].storageState(),
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const mobile = await mobileContext.newPage();
  mobile.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  await mobile.goto(origin + "/p/" + imported.page_id);
  await saved(mobile);
  await checkbox(mobile, "Review with a colleague").tap();
  for (const page of [a, b, mobile])
    await expect(checkbox(page, "Review with a colleague")).toBeChecked();
  const geometry = await mobile
    .locator(".wordgard-task-control")
    .first()
    .evaluate((label) => {
      const r = label.getBoundingClientRect();
      return {
        width: r.width,
        height: r.height,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    });
  assert.ok(geometry.width >= 44 && geometry.height >= 44, JSON.stringify(geometry));
  assert.equal(geometry.overflow, false);

  // The compact mobile bar: shown while the editor has focus, pinned to the
  // bottom of the visual viewport, formatting without losing editor focus,
  // and no floating selection toolbar alongside it.
  const bar = mobile.locator(".mobile-bar");
  await expect(bar).toHaveCount(0);
  const prose = mobile.locator(".page-block wg-content").first();
  await prose
    .locator("p")
    .first()
    .click({ position: { x: 24, y: 10 } });
  await expect(bar).toBeVisible();
  const placement = await bar.evaluate((element) => {
    const r = element.getBoundingClientRect();
    return { bottom: Math.round(r.bottom), height: innerHeight, width: Math.round(r.width) };
  });
  assert.equal(placement.bottom, placement.height, JSON.stringify(placement));
  assert.equal(placement.width, 390, JSON.stringify(placement));
  // The home indicator's room goes while a keyboard is up, however far iOS
  // pans the visual viewport. Emulation has neither, so stand in for an
  // iPhone's 34px inset and set what the viewport tracker would publish.
  const heights = await bar.evaluate(async (element) => {
    const style = document.documentElement.style;
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    style.setProperty("--safe-area-bottom", "34px");
    const heights = {};
    for (const [name, bottom, keyboard] of [
      ["closed", "0px", "0px"],
      ["keyboard", "380px", "380px"],
      ["panned", "0px", "380px"],
    ]) {
      style.setProperty("--vv-bottom", bottom);
      style.setProperty("--vv-keyboard", keyboard);
      await frame();
      heights[name] = Math.round(element.getBoundingClientRect().height);
    }
    style.setProperty("--vv-bottom", "0px");
    style.setProperty("--vv-keyboard", "0px");
    style.removeProperty("--safe-area-bottom");
    return heights;
  });
  assert.equal(heights.closed, heights.keyboard + 34, JSON.stringify(heights));
  assert.equal(heights.panned, heights.keyboard, JSON.stringify(heights));
  await prose
    .locator("p")
    .first()
    .evaluate((paragraph) => {
      const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
      const node = walker.nextNode();
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(4, node.textContent.length));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
  await expect(mobile.locator(".rich-toolbar.is-contextual:not([hidden])")).toHaveCount(0);
  const selectionAction = mobile.locator(".selection-comment-action");
  await expect(selectionAction).toBeHidden();
  assert.ok(await selectionAction.evaluate((button) => button.getBoundingClientRect().width > 0));
  const bold = bar.getByRole("button", { name: "Bold", exact: true });
  await bold.tap();
  await expect(bold).toHaveAttribute("aria-pressed", "true");
  assert.ok(
    await prose.evaluate((element) => element.contains(document.activeElement)),
    "the editor keeps focus, so the keyboard stays up",
  );
  await bold.tap();
  // With text selected, color is on the bar, and the format menu's second row
  // holds the lists.
  await bar.getByRole("button", { name: "More formatting" }).tap();
  await expect(mobile.getByRole("menuitemcheckbox", { name: "Task list" })).toBeVisible();
  await expect(mobile.getByRole("menuitem", { name: "Text color and highlight" })).toHaveCount(0);
  await bar.getByRole("button", { name: "Text color and highlight" }).tap();
  await mobile.getByRole("menuitemradio", { name: "Yellow highlight" }).tap();
  await expect(prose.locator('mark[data-highlight="yellow"]')).toHaveCount(1);
  await mobile.screenshot({ path: output + "/mobile-bar.png" });

  // With a keyboard up the header stays, and the format menu fits between it
  // and the bar in the height a small phone has left. Emulation has no software keyboard, so set what the
  // viewport tracker would publish for one.
  await mobile.evaluate(() => {
    document.documentElement.style.setProperty("--vv-height", "234px");
  });
  await bar.getByRole("button", { name: "More formatting" }).tap();
  const menu = mobile.getByRole("menu", { name: "More formatting" });
  await expect(menu).toBeVisible();
  const fit = await menu.evaluate((element) => {
    const header = document.querySelector(".app-header").getBoundingClientRect();
    return {
      top: Math.round(element.getBoundingClientRect().top),
      visibleTop: innerHeight - 234,
      headerBottom: Math.round(header.bottom),
    };
  });
  assert.ok(fit.top >= fit.visibleTop, JSON.stringify(fit));
  assert.ok(fit.headerBottom > 0, JSON.stringify(fit));
  await expect(
    mobile.locator(".app-header").getByRole("button", { name: "Comments" }),
  ).toBeVisible();

  // Focus leaving the editor and the bar without a pointer (here, code moving
  // it to the title) closes the menu and drops the bar.
  await mobile.getByRole("textbox", { name: "Page title" }).evaluate((title) => title.focus());
  await expect(menu).toHaveCount(0);
  await expect(bar).toHaveCount(0);
  await mobile.evaluate(() => {
    document.documentElement.style.removeProperty("--vv-height");
  });

  // Comment on the bar is an action. With only a caret it comments on that
  // paragraph; with a selection, on the selection. Showing the comments list
  // is the header's Comments button, the only one on the page.
  await prose
    .locator("p")
    .first()
    .click({ position: { x: 24, y: 10 } });
  await expect(bar).toBeVisible();
  await expect(mobile.getByRole("button", { name: /^Comments/ })).toHaveCount(1);
  await expect(
    mobile.locator(".app-header").getByRole("button", { name: "Comments" }),
  ).toBeVisible();
  await expect(bar.locator("button[aria-pressed]")).toHaveCount(0);
  const paragraphText = (await prose.locator("p").first().textContent()).trim();
  const commentParagraph = bar.getByRole("button", { name: "Comment on paragraph", exact: true });
  await expect(commentParagraph).not.toHaveAttribute("aria-pressed");
  await commentParagraph.tap();
  const sheet = mobile.getByRole("dialog", { name: "Comment on selection", exact: true });
  await expect(sheet).toBeVisible();
  await expect(
    sheet.getByRole("textbox", { name: "Comment on selection", exact: true }),
  ).toBeFocused();
  const draftPassage = async () =>
    (await prose.locator(".comment-draft-passage").allTextContents()).join("");
  await expect.poll(draftPassage).toBe(paragraphText);
  await mobile.screenshot({ path: output + "/mobile-comment-paragraph.png" });
  await sheet.getByRole("button", { name: "Cancel", exact: true }).tap();
  await expect(sheet).toHaveCount(0);
  const commentSelection = bar.getByRole("button", { name: "Comment on selection", exact: true });
  // Cancel returns focus to the editor and restores its selection, so retry
  // until the bar reports the new passage.
  await expect(async () => {
    await prose
      .locator("p")
      .first()
      .evaluate((paragraph) => {
        const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
        const node = walker.nextNode();
        const range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, Math.min(4, node.textContent.length));
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
    await expect(commentSelection).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15000 });
  await commentSelection.tap();
  await expect(sheet).toBeVisible();
  await expect.poll(draftPassage).toBe(paragraphText.slice(0, 4));
  await sheet.getByRole("button", { name: "Cancel", exact: true }).tap();
  await expect(sheet).toHaveCount(0);
  // Cancel hands focus back to the editor on its own schedule. Move focus to
  // the title until that refocus has happened, so the bar goes away for good.
  await expect(async () => {
    await mobile.getByRole("textbox", { name: "Page title" }).evaluate((title) => title.focus());
    await expect(bar).toHaveCount(0, { timeout: 1500 });
  }).toPass({ timeout: 15000 });

  // On a phone the header status is a dot with its label for screen readers.
  const phoneStatus = mobile.locator(".document-status [role=status]");
  await expect(phoneStatus).toHaveClass(/save-status--dot/);
  await expect(phoneStatus.locator(".save-status-label")).toHaveCount(0);
  await expect(phoneStatus.locator(".sr-only")).not.toHaveText("");
  // A full-page screenshot resets Chromium's touch emulation, so it comes last.
  await mobile.screenshot({ path: output + "/task-lists-mobile.png", fullPage: true });
  await mobileContext.close();
  checkpoint(stage);

  stage = "read-only task controls are disabled and create no changes (frontend fixture)";
  const readerContext = await browser.newContext({
    storageState: await contexts[0].storageState(),
  });
  const reader = await readerContext.newPage();
  reader.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  await reader.route(/\/api\/(auth\/session|connect)(\?|$)/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), canWrite: false } });
  });
  await reader.goto(origin + "/p/" + imported.page_id);
  await expect(content(reader)).toHaveAttribute("contenteditable", "false");
  // Readers get no formatting bar, so no Format menu and no list controls.
  await expect(reader.getByRole("button", { name: /text style$/ })).toHaveCount(0);
  for (const input of await reader.getByRole("checkbox").all()) await expect(input).toBeDisabled();
  const before = await call(a, "read_page", { page_id: imported.page_id });
  await content(reader).click();
  await reader.keyboard.type("Must not change a task");
  assert.deepEqual(
    (await call(a, "read_page", { page_id: imported.page_id })).revision,
    before.revision,
  );
  await reader.screenshot({ path: output + "/task-lists-read-only.png", fullPage: true });
  await readerContext.close();
  checkpoint(stage);

  stage = "Shift+Tab leaves a parent note and the child's passage comment attached";
  const commented = await create(
    "- [ ] Parent\n  - [x] Child label\n\n  Notes belonging to Parent",
    "Commented checklist",
  );
  const readCommented = () => call(a, "read_page", { page_id: commented.page_id });
  const source = await readCommented();
  const { result: thread } = await call(a, "manage_page_comment", {
    page_id: commented.page_id,
    node_id: source.outline.entries[0].node_id,
    action: "add",
    selected_text: "Child label",
    body: "Discuss the child",
    nonce: crypto.randomUUID(),
    revision: source.revision,
  });
  const { revision: commentedRevision } = await readCommented();
  await selectText(a, "Child label", true);
  await a.keyboard.press("Shift+Tab");
  await expect(content(a)).not.toBeFocused();
  await a.reload();
  await saved(a);
  const after = await readCommented();
  assert.deepEqual(after.revision, commentedRevision);
  const passage = after.comments.find(
    (comment) => comment.id === thread.thread_id,
  ).selectionContext;
  assert.equal(passage.status, "attached");
  assert.equal(passage.text, "Child label");
  await expect(content(a).locator("li li").getByRole("checkbox")).toBeChecked();
  checkpoint(stage);

  stage = "typed dash and star task shortcuts create real checkboxes";
  const typed = await create("", "Typed checklist");
  await content(a).click();
  await a.keyboard.type("- [ ] First task", { delay: 15 });
  for (const page of [a, b]) await expect(checkbox(page, "First task")).not.toBeChecked();
  await a.keyboard.press("Enter");
  await a.keyboard.press("Enter");
  await a.keyboard.type("* [x] Finished task", { delay: 15 });
  for (const page of [a, b]) await expect(checkbox(page, "Finished task")).toBeChecked();
  await saved(a);
  current = await call(a, "read_page", { page_id: typed.page_id });
  assert.match(markdown(current), /- \[ \] First task/);
  assert.match(markdown(current), /- \[x\] Finished task/);
  checkpoint(stage);

  for (const page of [a, b]) await expect(page.locator(".app > .error")).toHaveCount(0);
  assert.deepEqual(errors, [], "no unhandled page errors");
  for (const page_id of report.fixtures) {
    const value = await call(a, "read_page", { page_id });
    await call(a, "delete_page", {
      page_id,
      revision: value.revision,
      nonce: crypto.randomUUID(),
    });
    await purgeTrashedFixture(
      (operation, args) => call(a, operation, args),
      page_id,
      () => ({
        nonce: crypto.randomUUID(),
      }),
    );
  }
  report.cleaned = true;
  report.result = "pass";
} catch (error) {
  report.result = "fail";
  report.stage = stage;
  report.failure = String(error.stack ?? error);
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
  await writeFile(output + "/report.json", JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
