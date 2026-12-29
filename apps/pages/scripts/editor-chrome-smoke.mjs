// Editor chrome against the local Wordgard fixture: the reload banner stays in
// view while a Page scrolls, a person in the browser is labeled by name, a
// final code block can be left from the keyboard, blank space below the text
// accepts a caret, and task-list checkboxes sit in the list indent.
// Real local OIDC; no public Pages mutations.
import { smokeOutput, localSmokeOrigin, launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { purgeTrashedFixture } from "./purge-fixture.mjs";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN || "http://localhost:9894");
const output = await smokeOutput("/tmp/pages-editor-chrome-browser");
const browser = await launchSmokeBrowser();
const report = { origin, completed: [], errors: [], screenshots: [] };
const fixtures = [];
let stage = "local OIDC sign-in",
  a,
  b;

const content = (page) => page.locator(".page-block wg-content");
const banner = (page) => page.locator(".build-update");
function complete(name) {
  report.completed.push(name);
  console.log("PASS " + name);
}
async function shot(page, name) {
  const path = `${output}/${name}.png`;
  await page.screenshot({ path });
  report.screenshots.push(path);
}
async function tool(page, operation, args = {}) {
  const result = await page.evaluate(
    async ({ operation, args }) => {
      const response = await fetch("/api/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation, arguments: args }),
      });
      return { status: response.status, body: await response.json() };
    },
    { operation, args },
  );
  assert.equal(result.status, 200, `${operation}: ${JSON.stringify(result.body)}`);
  return result.body;
}
async function create(page, title, markdown) {
  const created = await tool(page, "create_page", {
    title: `${title} ${Date.now()}`,
    markdown,
    nonce: crypto.randomUUID(),
  });
  fixtures.push(created.page_id);
  return created.page_id;
}
const read = (page, pageId) => tool(page, "read_page", { page_id: pageId });
const markdownOf = (page) => page.blocks.map((block) => block.markdown).join("\n\n");
async function signIn(viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport });
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(error.message.slice(0, 1000)));
  await page.goto(origin + "/api/auth/login", { waitUntil: "domcontentloaded" });
  await expect(page.locator(".account-actions")).toBeVisible({
    timeout: 20000,
  });
  return page;
}
async function openPage(page, pageId, text) {
  await page.goto(`${origin}/p/${pageId}`);
  await expect(content(page).first()).toContainText(text, { timeout: 20000 });
}
/** Put Wordgard's caret at `pos` in the first block and wait for the DOM caret. */
async function caretAt(page, pick) {
  const root = content(page).first();
  await root.focus();
  await root.evaluate((element, pick) => {
    const editor = element.closest(".wordgard-document").wg;
    const doc = editor.state.doc;
    let pos = 0,
      target = null;
    for (const node of doc.content) {
      if (pick.type === node.type.name && target === null)
        target = pick.side === "end" ? pos + node.length - 1 : pos + 1 + (pick.offset ?? 0);
      pos += node.length;
    }
    if (target === null) throw Error(`no ${pick.type} block`);
    editor.dispatch({ selection: { anchor: target } });
  }, pick);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}
/**
 * Put the caret at the end of the last textblock, inside it: the last cell's
 * for a table. A position between blocks reads back from the DOM as one inside
 * a neighbour, so typing there would depend on whether a frame had passed.
 */
async function caretAtFinalEnd(page) {
  const root = content(page).first();
  await root.focus();
  await root.evaluate((element) => {
    const editor = element.closest(".wordgard-document").wg;
    let node = editor.state.doc,
      end = node.length;
    while (!node.isTextblock) {
      node = node.content.at(-1);
      end--;
    }
    editor.dispatch({ selection: { anchor: end } });
  });
}
const blockTypes = (page) =>
  content(page)
    .first()
    .evaluate((element) =>
      element.closest(".wordgard-document").wg.state.doc.content.map((node) => node.type.name),
    );

try {
  a = await signIn();

  stage = "blank space below the text continues writing";
  const continuationId = await create(
    a,
    "Click below the text",
    "## Board leadership\n\nTools to navigate",
  );
  await openPage(a, continuationId, "Tools to navigate");
  const continuation = a.getByRole("button", { name: "Continue writing", exact: true });
  for (const viewport of [
    { width: 1600, height: 1200 },
    { width: 390, height: 844 },
  ]) {
    await a.setViewportSize(viewport);
    await a.evaluate(() => window.scrollTo(0, 0));
    // Real coordinate clicks catch the old dead zone: clicking the button by
    // locator would pass even when it covered only the first seven rem.
    for (const distanceFromBottom of [180, 8]) {
      const point = await content(a)
        .first()
        .evaluate((element, y) => {
          const box = element.getBoundingClientRect();
          return { x: box.left + box.width / 2, y };
        }, viewport.height - distanceFromBottom);
      assert.equal(
        await a.evaluate(
          ({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".writing-continuation"),
          point,
        ),
        true,
        `blank space is clickable at ${viewport.width}px wide, ${distanceFromBottom}px from bottom`,
      );
      await a.mouse.click(point.x, point.y);
      await expect(content(a).first()).toBeFocused();
      assert.deepEqual(await blockTypes(a), ["Heading", "Paragraph", "Paragraph"]);
      await expect(content(a).first().locator("p").last()).toBeEmpty();
    }
    await expect(continuation.locator(".writing-continuation-label")).toHaveCSS("opacity", "0");
    await shot(a, `click-below-text-${viewport.width}`);
  }
  await a.keyboard.type("Writing from below the text.");
  await expect(content(a).first().locator("p").last()).toHaveText("Writing from below the text.");
  await expect
    .poll(async () => markdownOf(await read(a, continuationId)))
    .toBe("## Board leadership\n\nTools to navigate\n\nWriting from below the text.");
  // Keyboard access still reaches the same continuation action.
  await continuation.focus();
  await expect(continuation.locator(".writing-continuation-label")).toHaveCSS("opacity", "1");
  await continuation.press("Enter");
  await expect(content(a).first()).toBeFocused();
  await expect(content(a).first().locator("p").last()).toBeEmpty();
  await a.setViewportSize({ width: 1280, height: 900 });
  complete("Blank space to the viewport bottom accepts a caret at desktop and phone widths");

  stage = "reload banner stays visible when scrolled";
  const longId = await create(
    a,
    "Banner scroll",
    Array.from(
      { length: 60 },
      (_, index) => `Paragraph ${index + 1} keeps the Page tall enough to scroll.`,
    ).join("\n\n"),
  );
  await openPage(a, longId, "Paragraph 60");
  // A deploy under an open tab: an optional update shows a compact header action
  // with no layout shift; when reload blocks on unsaved edits it escalates to a
  // sticky full-bleed strip while the Page stays editable.
  const current = await a.evaluate(async () => (await fetch("/health")).json());
  const nextBuild = current.build === "b".repeat(12) ? "c".repeat(12) : "b".repeat(12);
  let blockSaves = false;
  await a.route("**/api/**", async (route) => {
    if (blockSaves && route.request().url().includes("/api/saved")) {
      await route.abort();
      return;
    }
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "x-pages-build": nextBuild },
    });
  });
  await caretAt(a, { type: "Paragraph", offset: 3 });
  await a.keyboard.insertText("!");
  await expect(a.locator(".build-update-action")).toContainText("Reload to update", {
    timeout: 30000,
  });
  await expect(banner(a)).toHaveCount(0);

  // Block saves and click Reload to escalate to the full-bleed strip while editable.
  blockSaves = true;
  await caretAt(a, { type: "Paragraph", offset: 4 });
  await a.keyboard.insertText("!");
  await a.locator(".build-update-action").click();
  await expect(banner(a).locator(".build-update-message")).toHaveText(
    "App updated. Reload to use the latest version.",
    { timeout: 30000 },
  );
  await expect(banner(a)).toHaveAttribute("role", "status");
  const surface = (locator) =>
    locator.evaluate((element) => getComputedStyle(element).backgroundColor);
  const noticeSurface = await surface(banner(a));
  assert.notEqual(await surface(a.locator(".app-header")), noticeSurface);
  assert.notEqual(await surface(a.locator(".document article")), noticeSurface);
  const headerBorderBottom = await a
    .locator(".app-header")
    .evaluate((element) => getComputedStyle(element).borderBottomWidth);
  assert.equal(headerBorderBottom, "1px", "header keeps a 1px hairline above the strip");
  await a.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => a.evaluate(() => scrollY)).toBeGreaterThan(400);
  const stuck = async () =>
    a.evaluate(() => {
      const header = document.querySelector(".app-header").getBoundingClientRect();
      const notice = document.querySelector(".build-update").getBoundingClientRect();
      const toolbar = document.querySelector(".toolbar-host .rich-toolbar.is-pinned");
      const hit = document.elementFromPoint(notice.left + 4, notice.top + notice.height / 2);
      return {
        headerBottom: Math.round(header.bottom),
        top: Math.round(notice.top),
        bottom: Math.round(notice.bottom),
        toolbarBottom: toolbar
          ? Math.round(toolbar.closest(".toolbar-host").getBoundingClientRect().bottom)
          : null,
        onTop: !!hit?.closest(".build-update"),
      };
    });
  let geometry = await stuck();
  assert.equal(geometry.top, geometry.headerBottom, JSON.stringify(geometry));
  assert.ok(geometry.onTop, "the banner is not covered by the document");
  await shot(a, "banner-scrolled");
  // With formatting pinned, the banner sits below the toolbar.
  await caretAt(a, { type: "Paragraph", offset: 3 });
  await a.keyboard.press("Alt+F10");
  await expect(a.locator("#page-formatting .rich-toolbar.is-pinned")).toBeVisible();
  await a.keyboard.press("Escape");
  await a.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect
    .poll(async () => {
      geometry = await stuck();
      return geometry.toolbarBottom !== null && geometry.top === geometry.toolbarBottom;
    })
    .toBe(true);
  assert.ok(geometry.toolbarBottom > geometry.headerBottom, JSON.stringify(geometry));
  assert.ok(geometry.onTop, "the banner is not covered by the document");
  assert.notEqual(await surface(a.locator("#page-formatting")), noticeSurface);
  await shot(a, "banner-under-toolbar");
  await a.getByRole("button", { name: "Comments", exact: true }).click();
  await expect(a.locator("#page-comments")).toBeVisible();
  await a
    .locator("#page-formatting")
    .getByRole("button", { name: "Insert", exact: true })
    .click({ trial: true });
  await a.getByRole("button", { name: "Close comments", exact: true }).click();
  // A phone-sized window keeps it under the header too.
  await a.keyboard.press("Alt+F10");
  await a.setViewportSize({ width: 390, height: 760 });
  await a.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect
    .poll(async () => {
      geometry = await stuck();
      return geometry.onTop && geometry.top >= geometry.headerBottom - 1;
    })
    .toBe(true);
  await shot(a, "banner-phone");
  await a.unrouteAll({ behavior: "wait" });
  await a.setViewportSize({ width: 1280, height: 900 });
  complete("Reload banner sticks under the header and the pinned toolbar while scrolled");

  stage = "a person in the browser is labeled by name";
  b = await signIn();
  const presenceId = await create(a, "Browser presence", "Writer two puts a caret here.");
  await openPage(a, presenceId, "Writer two");
  await openPage(b, presenceId, "Writer two");
  const name = (await a.evaluate(async () => (await fetch("/api/auth/session")).json())).identity
    .displayName;
  assert.ok(name, "the local account has a display name");
  await caretAt(b, { type: "Paragraph", offset: 6 });
  await b.keyboard.press("ArrowRight");
  const caret = a.locator(".peer-caret").first();
  await expect(caret).toBeVisible({ timeout: 20000 });
  await expect(caret.locator("> span")).toHaveText(name);
  await expect(caret.locator("> span")).not.toContainText("Browser");
  await caret.scrollIntoViewIfNeeded();
  await shot(a, "browser-presence-label");
  await b.context().close();
  b = null;
  complete(`Browser presence shows "${name}" without a driver label`);

  stage = "leaving a final code block, table or image";
  const finals = [
    ["code block", "```js\nlet x = 1\n```", "CodeBlock"],
    ["table", "| a | b |\n| --- | --- |\n| 1 | 2 |", "Table"],
    ["image", "Caption ![Diagram](https://example.invalid/diagram.png)", "Paragraph"],
  ];
  const ways = {
    ArrowDown: async () => {
      await caretAtFinalEnd(a);
      await a.keyboard.press("ArrowDown");
    },
    "Mod-Enter": async () => {
      await caretAtFinalEnd(a);
      await a.keyboard.press("ControlOrMeta+Enter");
    },
    "click below": async () => {
      const box = await content(a)
        .first()
        .evaluate((root) => {
          const last = root.lastElementChild.getBoundingClientRect();
          return { x: last.left + 40, y: last.bottom + 8 };
        });
      await a.mouse.click(box.x, box.y);
    },
  };
  let shotTaken = false;
  for (const [kind, markdown, finalType] of finals)
    for (const [way, act] of Object.entries(ways)) {
      const pageId = await create(a, `Leave ${kind} ${way}`, `Intro\n\n${markdown}`);
      const before = await read(a, pageId);
      await openPage(a, pageId, "Intro");
      assert.deepEqual(await blockTypes(a), ["Paragraph", finalType], `${kind}: no extra line`);
      // Opening the Page writes nothing.
      await a.waitForTimeout(300);
      assert.deepEqual((await read(a, pageId)).revision, before.revision, `${kind}: open wrote`);
      await act();
      await expect.poll(() => blockTypes(a)).toEqual(["Paragraph", finalType, "Paragraph"]);
      await a.keyboard.insertText("After.");
      await expect
        .poll(async () => markdownOf(await read(a, pageId)), {
          timeout: 20000,
          message: `${way} at the end of a final ${kind}`,
        })
        .toBe(`Intro\n\n${markdown}\n\nAfter.`);
      if (!shotTaken && kind === "code block") {
        await shot(a, "code-exit-arrow-down");
        shotTaken = true;
      }
    }
  // A final paragraph of images on separate lines: ArrowDown from a selected
  // image moves to the next line, and adds a paragraph only from the last.
  const figure = (n) => `![Figure ${n}](https://example.invalid/figure-${n}.png)`;
  const figures = `${figure(1)}\\\n${figure(2)}\\\n${figure(3)}`;
  const figuresId = await create(a, "Image lines", `Intro\n\n${figures}`);
  const figuresBefore = await read(a, figuresId);
  await openPage(a, figuresId, "Intro");
  // These deliberately unavailable URLs render a fallback inside the stable
  // logical image widget. Navigation must still use the native image node.
  const figuresWidgets = content(a).first().locator(".pages-image");
  await expect(figuresWidgets).toHaveCount(3);
  for (const widget of await figuresWidgets.all())
    await expect(widget).toHaveAttribute("data-image-state", "failed");
  const firstFigure = figuresWidgets.first();
  await firstFigure.click();
  await expect(
    firstFigure.locator("xpath=ancestor::*[contains(@class, 'wg-selected-node')]"),
  ).toHaveCount(1);
  await a.keyboard.press("ArrowDown");
  await a.keyboard.press("ArrowDown");
  assert.deepEqual(await blockTypes(a), ["Paragraph", "Paragraph"]);
  await a.waitForTimeout(300);
  assert.deepEqual(
    (await read(a, figuresId)).revision,
    figuresBefore.revision,
    "moved, not written",
  );
  await a.keyboard.press("ArrowDown");
  await expect.poll(() => blockTypes(a)).toEqual(["Paragraph", "Paragraph", "Paragraph"]);
  await a.keyboard.insertText("Below the figures.");
  await expect
    .poll(async () => markdownOf(await read(a, figuresId)), { timeout: 20000 })
    .toBe(`Intro\n\n${figures}\n\nBelow the figures.`);
  // ArrowDown elsewhere in a code block moves as usual.
  const linesId = await create(a, "Code lines", "```py\nprint(1)\nprint(2)\n```");
  await openPage(a, linesId, "print(2)");
  await caretAt(a, { type: "CodeBlock", offset: 3 });
  await a.keyboard.press("ArrowDown");
  assert.deepEqual(await blockTypes(a), ["CodeBlock"]);
  // Mod-Enter from the middle of a code block leaves it.
  await a.keyboard.press("ControlOrMeta+Enter");
  await a.keyboard.insertText("Left with Mod-Enter.");
  await expect
    .poll(async () => markdownOf(await read(a, linesId)), { timeout: 20000 })
    .toBe("```py\nprint(1)\nprint(2)\n```\n\nLeft with Mod-Enter.");
  // A real empty paragraph after a final code block survives a language change.
  const languageId = await create(a, "Code language", "Intro\n\n```js\nlet x = 1\n```");
  await openPage(a, languageId, "let x = 1");
  await caretAtFinalEnd(a);
  await a.keyboard.press("ArrowDown");
  await expect.poll(() => blockTypes(a)).toEqual(["Paragraph", "CodeBlock", "Paragraph"]);
  await a.locator("select.wg-code-language").selectOption("python");
  await expect.poll(() => blockTypes(a)).toEqual(["Paragraph", "CodeBlock", "Paragraph"]);
  await caretAtFinalEnd(a);
  await a.keyboard.insertText("Still here.");
  await expect
    .poll(async () => markdownOf(await read(a, languageId)), { timeout: 20000 })
    .toBe("Intro\n\n```python\nlet x = 1\n```\n\nStill here.");
  // The block-type menu offers code blocks.
  await caretAt(a, { type: "Paragraph", offset: 2 });
  await a.keyboard.press("Alt+F10");
  const style = a.locator("#page-formatting").getByRole("button", { name: "Text, text style" });
  await style.click();
  const formatMenu = a.getByRole("menu", { name: "Text style and formatting" });
  await expect(formatMenu.getByRole("menuitemradio", { name: "Code, Code block" })).toHaveCount(1);
  // The menu holds the styles, then every mark and list, a row each.
  assert.deepEqual(
    await formatMenu.evaluate((menu) =>
      [...menu.querySelectorAll('[role="group"]')].map((row) =>
        [...row.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")),
      ),
    ),
    [
      ["Text, Paragraph", "H1, Heading 1", "H2, Heading 2", "H3, Heading 3", "Code, Code block"],
      ["Bold", "Italic", "Strikethrough", "Inline code"],
      ["Bulleted list", "Numbered list", "Task list"],
    ],
  );
  // Arrows walk the grid; Escape returns to the button.
  await expect(formatMenu.getByRole("menuitemradio", { name: "Text, Paragraph" })).toBeFocused();
  await a.keyboard.press("ArrowRight");
  await expect(formatMenu.getByRole("menuitemradio", { name: "H1, Heading 1" })).toBeFocused();
  await a.keyboard.press("ArrowDown");
  await expect(formatMenu.getByRole("menuitemcheckbox", { name: "Italic" })).toBeFocused();
  await a.keyboard.press("Escape");
  await expect(formatMenu).toHaveCount(0);
  await expect(style).toBeFocused();
  // Closing the picker without choosing a file keeps keyboard focus on Insert.
  // Playwright intercepts the picker only after its listener reaches the
  // renderer, and a key press can get there first. Listening before the menu
  // opens puts awaited page round trips between the two.
  const insert = a.locator("#page-formatting").getByRole("button", { name: "Insert", exact: true });
  const chooser = a.waitForEvent("filechooser");
  await insert.focus();
  await a.keyboard.press("Enter");
  await expect(a.getByRole("menuitem", { name: "Insert image or dataset" })).toBeFocused();
  await a.keyboard.press("Enter");
  await (await chooser).setFiles([]);
  await expect(insert).toBeFocused();
  // History, the Format menu, the marks used most, Insert, and Comment last.
  const order = await a
    .locator("#page-formatting .rich-toolbar.is-pinned")
    .evaluate((bar) =>
      [...bar.querySelectorAll("button,select")].map((control) =>
        control.getAttribute("aria-label"),
      ),
    );
  assert.deepEqual(
    order,
    [
      "Undo",
      "Redo",
      "Text, text style",
      "Bold",
      "Italic",
      "Link",
      "Text color and highlight",
      "Insert",
      "Comment on paragraph",
    ],
    JSON.stringify(order),
  );
  // With nothing selected, the bar's Comment takes the caret's paragraph.
  await a.getByRole("button", { name: "Comment on paragraph", exact: true }).click();
  const paragraphComposer = a.getByRole("dialog", { name: "Comment on selection", exact: true });
  await expect(paragraphComposer.getByRole("textbox")).toBeFocused();
  await expect(a.locator(".comment-draft-passage")).toHaveText("Intro");
  await a.keyboard.press("Escape");
  await a.keyboard.press("Escape");
  await expect(paragraphComposer).toHaveCount(0);
  // An empty paragraph has nothing to comment on.
  await caretAtFinalEnd(a);
  await a.keyboard.press("Enter");
  await expect(a.getByRole("button", { name: "Comment on selection", exact: true })).toBeDisabled();
  await a.keyboard.press("Backspace");
  await caretAt(a, { type: "Paragraph", offset: 2 });
  await a.locator("#page-formatting .rich-toolbar.is-pinned").screenshot({
    path: `${output}/toolbar-order.png`,
  });
  report.screenshots.push(`${output}/toolbar-order.png`);
  await a.keyboard.press("Alt+F10");
  complete(
    "ArrowDown, Mod-Enter and a click below leave a final code block, table or image; toolbar order",
  );

  stage = "editing an existing line as a list";
  for (const width of [1280, 390]) {
    await a.setViewportSize({ width, height: 900 });
    const id = await create(a, "List shortcuts", "First");
    await openPage(a, id, "First");
    await caretAt(a, { type: "Paragraph", offset: 0 });
    await a.keyboard.type("1. ");
    const editor = content(a).first();
    await expect(editor.locator("ol > li")).toHaveText("First");
    await a.keyboard.press("End");
    await a.keyboard.press("Enter");
    await a.keyboard.press("Tab");
    await a.keyboard.type("Second <- item");
    await expect(editor.locator("ol > li > ol > li")).toHaveText("Second <- item");
    await expect(editor.locator(".wg-symbol")).toHaveAttribute("data-symbol", "←");
    await a.keyboard.press("Shift+Tab");
    await expect(editor.locator("ol > li")).toHaveText(["First", "Second <- item"]);
    await a.keyboard.press("Shift+Tab");
    await expect(editor).not.toBeFocused();
    if (width === 1280) {
      // Saved draws nothing and takes no room beside the account.
      const savedStatus = a.locator(".save-status--saved");
      await expect(savedStatus).toBeAttached();
      await expect(savedStatus.locator("svg, .status-dot")).toHaveCount(0);
      const gap = await a.evaluate(() => {
        const controls = document.querySelector(".document-controls").getBoundingClientRect();
        const account = document.querySelector(".account-actions").getBoundingClientRect();
        return account.left - controls.right;
      });
      assert.ok(
        gap >= 0 && gap <= 10,
        `the saved status leaves no hole in the header and overlaps nothing: ${gap}px`,
      );
    }
  }
  await a.setViewportSize({ width: 1280, height: 900 });
  complete("Typing a list prefix keeps existing prose, and Tab nests the new row at both widths");

  stage = "task-list checkbox indent";
  const tasksId = await create(
    a,
    "Checkbox indent",
    "Prose edge\n\n- bullet one\n- bullet two\n\n- [ ] task one\n- [x] task two",
  );
  await openPage(a, tasksId, "task two");
  const indent = await content(a)
    .first()
    .evaluate((root) => {
      const rect = (element) => element.getBoundingClientRect();
      const prose = rect(root.querySelector(":scope > p"));
      const bullets = root.querySelector("ul:not([data-task-list])");
      const tasks = root.querySelector("ul[data-task-list]");
      const box = rect(tasks.querySelector("input[type=checkbox]"));
      const text = rect(tasks.querySelector(".wordgard-task-content p"));
      const em = parseFloat(getComputedStyle(tasks).fontSize);
      return {
        em,
        bulletPadding: parseFloat(getComputedStyle(bullets).paddingInlineStart),
        taskPadding: parseFloat(getComputedStyle(tasks).paddingInlineStart),
        boxInset: box.left - prose.left,
        gap: text.left - box.right,
        bulletText: rect(bullets.querySelector("li p")).left - prose.left,
        taskText: text.left - prose.left,
      };
    });
  // A bullet's disc starts about 0.45em in; the checkbox starts there too.
  assert.ok(Math.abs(indent.boxInset - 0.45 * indent.em) <= 1.5, JSON.stringify(indent));
  assert.ok(indent.gap >= 6, JSON.stringify(indent));
  assert.ok(indent.taskPadding > indent.bulletPadding, JSON.stringify(indent));
  report.indent = indent;
  await content(a)
    .first()
    .screenshot({ path: `${output}/checkbox-indent.png` });
  report.screenshots.push(`${output}/checkbox-indent.png`);
  complete("Task-list checkboxes start at the bullet indent");

  stage = "dark-mode cell selection keeps highlight text color";
  const cellsId = await create(
    a,
    "Dark cell selection",
    'Before the table\n\n| Name | Value |\n| --- | --- |\n| <mark data-color="yellow">marked cell</mark> | plain cell |\n| lower left | lower right |',
  );
  await a.evaluate(() => localStorage.setItem("nteract.pages.theme", "dark"));
  await openPage(a, cellsId, "lower right");
  await content(a).first().focus();
  // A DOM range across cells becomes Wordgard's cell selection.
  await content(a)
    .first()
    .evaluate((root) => {
      const text = (needle) =>
        [...root.querySelectorAll("td, th")]
          .map((cell) => document.createTreeWalker(cell, NodeFilter.SHOW_TEXT))
          .map((walker) => {
            for (let node = walker.nextNode(); node; node = walker.nextNode())
              if (node.data.includes(needle)) return node;
            return null;
          })
          .find(Boolean);
      const from = text("Name");
      const to = text("lower right");
      getSelection().setBaseAndExtent(from, 0, to, to.data.length);
    });
  await expect(content(a).first().locator(".wg-selected-cell mark")).toHaveCount(1);
  const cellSelection = await content(a)
    .first()
    .evaluate((root) => {
      const mark = root.querySelector(".wg-selected-cell mark");
      const selection = getComputedStyle(mark, "::selection");
      // The default theme gives accent and muted the same color. A custom
      // accent distinguishes the selection fill from the header's muted fill.
      const header = root.querySelector('.wg-selected-cell[data-table-header="true"]');
      root.style.setProperty("--accent", "rgb(1, 2, 3)");
      const selectedHeader = getComputedStyle(header).backgroundColor;
      root.style.removeProperty("--accent");
      return {
        dark: document.documentElement.classList.contains("dark"),
        text: getComputedStyle(mark).color,
        selectedHeader,
        selectionText: selection.color,
        selectionBackground: selection.backgroundColor,
      };
    });
  // Wordgard clears the selection fill in a selected cell; the highlight's
  // dark text must not take the dark theme's near-white selection color.
  assert.equal(cellSelection.selectedHeader, "rgb(1, 2, 3)");
  assert.equal(cellSelection.dark, true, JSON.stringify(cellSelection));
  assert.equal(
    cellSelection.selectionBackground,
    "rgba(0, 0, 0, 0)",
    JSON.stringify(cellSelection),
  );
  assert.equal(cellSelection.selectionText, cellSelection.text, JSON.stringify(cellSelection));
  report.cellSelection = cellSelection;
  await content(a)
    .first()
    .screenshot({ path: `${output}/dark-cell-selection.png` });
  report.screenshots.push(`${output}/dark-cell-selection.png`);
  await a.evaluate(() => localStorage.removeItem("nteract.pages.theme"));
  complete("Dark-mode cell selection keeps a highlight's own text color");

  stage = "selection toolbar leaves with its selection";
  const scrolledId = await create(
    a,
    "Selection toolbar and scrolling",
    Array.from(
      { length: 40 },
      (_, index) => `Line ${index + 1}. ${"Words to scroll past. ".repeat(8)}`,
    ).join("\n\n"),
  );
  await a.setViewportSize({ width: 1440, height: 900 });
  await openPage(a, scrolledId, "Line 40.");
  const bubble = a.locator("#page-formatting .rich-toolbar");
  const chosen = content(a).first().locator("p", { hasText: "Line 20." });
  /** Scroll so the selected line's top is `offset` pixels below the header. */
  const scrollChosen = (offset) =>
    chosen.evaluate((element, offset) => {
      const header = document.querySelector(".app-header").getBoundingClientRect().bottom;
      window.scrollBy(0, element.getBoundingClientRect().top - header - offset);
    }, offset);
  /** The gap between the toolbar and the selection, whichever side it is on. */
  const bubbleGap = () =>
    bubble.evaluate((element) => {
      const bar = element.getBoundingClientRect();
      const range = getSelection().getRangeAt(0).getBoundingClientRect();
      return Math.round(Math.max(range.top - bar.bottom, bar.top - range.bottom));
    });
  const besideSelection = async () => {
    await expect(bubble).toBeVisible();
    await expect.poll(bubbleGap).toBeGreaterThanOrEqual(8);
    assert.ok((await bubbleGap()) <= 12, "formatting sits beside the selected words");
  };
  await scrollChosen(300);
  const line = await chosen.boundingBox();
  await a.mouse.move(line.x + 2, line.y + 12);
  await a.mouse.down();
  await a.mouse.move(line.x + 300, line.y + 12, { steps: 8 });
  await a.mouse.up();
  await besideSelection();
  const selected = await a.evaluate(() => getSelection().toString());
  // Past the top, then past the bottom. Each return brings the toolbar back.
  for (const offset of [-200, 1400]) {
    await scrollChosen(offset);
    await expect(bubble).toBeHidden();
    await shot(a, `selection-toolbar-away-${offset < 0 ? "above" : "below"}`);
    await scrollChosen(300);
    await besideSelection();
  }
  // An open menu closes with the toolbar, and the editor keeps the focus.
  await bubble.getByRole("button", { name: "Text, text style" }).click();
  const styleMenu = a.getByRole("menu", { name: "Text style and formatting" });
  await expect(styleMenu.locator(":focus")).toHaveCount(1);
  await scrollChosen(-200);
  await expect(bubble).toBeHidden();
  await expect(styleMenu).toHaveCount(0);
  await expect(content(a).first()).toBeFocused();
  assert.equal(await a.evaluate(() => getSelection().toString()), selected);
  await scrollChosen(300);
  await besideSelection();
  // A selection taller than the view keeps its toolbar in the text column.
  await a.keyboard.press("ControlOrMeta+a");
  await scrollChosen(300);
  await expect(bubble).toBeVisible();
  await expect
    .poll(async () => (await bubble.boundingBox()).x)
    .toBeGreaterThan((await content(a).first().boundingBox()).x);
  await a.setViewportSize({ width: 1280, height: 900 });
  complete("The selection toolbar hides with a scrolled-away selection and returns with it");

  stage = "Go to from the header's field";
  await a.setViewportSize({ width: 1280, height: 900 });
  const goToId = await create(
    a,
    "Go to fixture",
    [
      "## First part",
      "Opening text.",
      ...Array(30).fill("Filler line."),
      "## Last part",
      "End.",
    ].join("\n\n"),
  );
  await openPage(a, goToId, "Opening text.");
  const field = a.getByRole("button", { name: /^Go to, Go to fixture/ });
  // At rest the field names the Page.
  await expect(field).toHaveText(/^Go to fixture \d+$/);
  // The field sits in the middle of the header, clear of the brand and the
  // Page's controls.
  const placed = await a.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const field = box(".app-header .document-switcher");
    return {
      centre: (field.left + field.right) / 2,
      width: field.width,
      brand: box(".app-header .brand").right,
      actions: box(".app-header .header-actions").left,
      left: field.left,
      right: field.right,
    };
  });
  assert.ok(Math.abs(placed.centre - 640) < 2, JSON.stringify(placed));
  assert.ok(placed.width > 300 && placed.width <= 480, JSON.stringify(placed));
  assert.ok(placed.brand < placed.left && placed.right < placed.actions, JSON.stringify(placed));
  // A narrower window shrinks the field before it crowds its neighbours.
  await a.setViewportSize({ width: 700, height: 900 });
  const narrow = await a.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const field = box(".app-header .document-switcher");
    return {
      width: field.width,
      clear:
        box(".app-header .brand").right <= field.left &&
        field.right <= box(".app-header .header-actions").left,
    };
  });
  assert.ok(narrow.clear && narrow.width >= 120, JSON.stringify(narrow));
  await a.setViewportSize({ width: 1280, height: 900 });
  await field.click();
  const goTo = a.getByRole("dialog", { name: "Go to", exact: true });
  // Go to opens in place: its field covers the header's, the panel hangs
  // under the header, and it has no title row or close button.
  const typed = goTo.getByRole("combobox", { name: "Search this Page and your Pages" });
  await expect(typed).toBeFocused();
  const inPlace = await a.evaluate(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const header = box(".app-header .document-switcher");
    const over = box("dialog.page-picker[open] .picker-search");
    return {
      field: ["left", "top", "width", "height"].every((side) => header[side] === over[side]),
      panel: box("dialog.page-picker[open] .picker-content").top,
      footer: box("dialog.page-picker[open] .picker-footer").bottom <= innerHeight,
    };
  });
  assert.ok(inPlace.field && inPlace.panel >= 64 && inPlace.footer, JSON.stringify(inPlace));
  await expect(goTo.getByRole("heading", { name: "Go to" })).toBeHidden();
  await expect(goTo.getByRole("button", { name: "Close Go to" })).toBeHidden();
  // The field's ring follows focus: it leaves when focus moves to the panel.
  const ring = () =>
    goTo.locator(".picker-search").evaluate((element) => getComputedStyle(element).outlineStyle);
  assert.equal(await ring(), "solid");
  await a.keyboard.press("Tab");
  assert.equal(await ring(), "none");
  // Comments, Share and ⋯ are in the header at this width, so the panel has
  // none of them: it starts with this Page's headings.
  await expect(goTo.getByRole("group", { name: "This Page", exact: true })).toHaveCount(0);
  await expect(goTo.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
  await a.screenshot({ path: `${output}/go-to.png` });
  report.screenshots.push(`${output}/go-to.png`);
  await goTo.getByRole("option", { name: "Last part" }).click();
  await expect(goTo).toHaveCount(0);
  await expect(content(a).first().locator("h2", { hasText: "Last part" })).toBeInViewport();
  // Escape returns to the field.
  await field.click();
  await a.keyboard.press("Escape");
  await expect(goTo).toHaveCount(0);
  await expect(field).toBeFocused();
  // Searching lists where this Page's text holds the words, under the heading
  // each sits in, in place of the Page's actions and outline.
  await a.evaluate(() => scrollTo(0, 0));
  await field.click();
  const search = goTo.getByRole("combobox", { name: "Search this Page and your Pages" });
  const found = goTo.getByRole("group", { name: "On this Page" });
  // With text in the field the groups replace the resting lists and the
  // footer. A group shows three rows until Show all.
  await search.fill("filler");
  await expect(found.locator(".picker-section")).toHaveText("On this Page 8");
  await expect(found.getByRole("option", { name: /^(?!Show all)/ })).toHaveCount(3);
  await found.getByRole("option", { name: "Show all 8 matches" }).click();
  await expect(found.getByRole("option", { name: /^(?!Show all)/ })).toHaveCount(8);
  // Show all is gone; focus is on the first row it revealed.
  await expect(found.getByRole("option", { name: /^(?!Show all)/ }).nth(3)).toBeFocused();
  await expect(goTo.getByRole("group", { name: "This Page", exact: true })).toHaveCount(0);
  await expect(goTo.getByRole("group", { name: "Pages", exact: true })).toHaveCount(0);
  await expect(goTo.locator(".picker-footer")).toHaveCount(0);
  await expect(goTo.getByRole("option", { name: "New Page “filler”" })).toBeVisible();
  // A title that holds the text is in Titles, first.
  await search.fill("go to fix");
  await expect(
    goTo.getByRole("group", { name: "Titles" }).getByRole("option").first(),
  ).toContainText("Go to fixture");
  // The arrow keys move through the rows with focus in the field, and Enter
  // opens the active one. With none active, Enter opens the first result.
  await expect(search).toHaveAttribute("role", "combobox");
  await search.press("ArrowDown");
  const firstRow = goTo.getByRole("option").first();
  await expect(firstRow).toHaveAttribute("aria-selected", "true");
  await expect(search).toHaveAttribute("aria-activedescendant", await firstRow.getAttribute("id"));
  await expect(search).toBeFocused();
  await search.fill("end.");
  await expect(found.getByRole("option")).toHaveCount(1);
  await expect(goTo.locator('[role="option"][aria-selected="true"]')).toHaveCount(0);
  await search.press("Enter");
  await expect(goTo).toHaveCount(0);
  await expect(content(a).first().locator("h2", { hasText: "Last part" })).toBeInViewport();
  await a.evaluate(() => scrollTo(0, 0));
  await field.click();
  await search.fill("zebra");
  await expect(goTo.getByText("Nothing in this Page matches.")).toBeVisible();
  // The list holds rows only: the line follows it.
  await expect(goTo.getByRole("listbox").getByText("Nothing in this Page matches.")).toHaveCount(0);
  // With no result, Enter creates nothing: New Page needs the arrow first.
  await search.press("Enter");
  await expect(goTo).toBeVisible();
  // Shift with an arrow selects in the field and moves no row.
  await search.press("Shift+ArrowUp");
  await expect(goTo.locator('[role="option"][aria-selected="true"]')).toHaveCount(0);
  await search.fill("end.");
  await expect(found.getByRole("option", { name: /^(?!Show all)/ })).toHaveCount(1);
  await expect(found.getByRole("option", { name: /^(?!Show all)/ })).toContainText("Last part");
  await expect(found.locator("mark")).toHaveText("End.");
  await a.screenshot({ path: `${output}/go-to-search.png` });
  report.screenshots.push(`${output}/go-to-search.png`);
  await found.getByRole("option", { name: /^(?!Show all)/ }).click();
  await expect(goTo).toHaveCount(0);
  await expect(content(a).first().locator("h2", { hasText: "Last part" })).toBeInViewport();
  // A narrow window keeps the chevron beside the brand.
  await a.setViewportSize({ width: 390, height: 900 });
  await expect(field.locator(".go-to-field-label")).toBeHidden();
  // A narrow window with a mouse is not the phone's sheet: Go to is a titled
  // dialog there, and it still ends in the footer.
  await field.click();
  await expect(goTo.getByRole("heading", { name: "Go to" })).toBeVisible();
  await expect(goTo.locator(".picker-footer")).toBeVisible();
  await expect(goTo.locator(".picker-footer").getByRole("button", { name: "Trash" })).toBeVisible();
  await goTo.getByRole("button", { name: "Close Go to" }).click();
  await expect(goTo).toHaveCount(0);
  await a.setViewportSize({ width: 1280, height: 900 });
  complete("Go to opens from the header's field with this Page's headings and actions");

  stage = "A text match in another Page";
  const word = `quokkawort${Date.now()}`;
  const farId = await create(
    a,
    "Far fixture",
    [
      "## Near part",
      "Opening text.",
      ...Array(40).fill("Filler line."),
      "## Deep part",
      `The ${word} is here.`,
    ].join("\n\n"),
  );
  for (let started = Date.now(); ; await a.waitForTimeout(200)) {
    const answer = await tool(a, "search_pages", { query: word });
    if (answer.results?.some((result) => result.page_id === farId)) break;
    assert.ok(Date.now() - started < 20000, "the far fixture never became searchable");
  }
  await openPage(a, goToId, "Opening text.");
  await field.click();
  await search.fill(word);
  const elsewhere = goTo.getByRole("group", { name: "Text in other Pages" });
  await expect(elsewhere.getByRole("option")).toHaveCount(1);
  await expect(elsewhere).toHaveAttribute("aria-busy", "false");
  await elsewhere.getByRole("option").click();
  await expect(goTo).toHaveCount(0);
  await expect(a).toHaveURL(new RegExp(`/p/${farId}.*#deep-part$`));
  // The first click lands on the match's heading, well below the fold.
  await expect(content(a).first().locator("h2", { hasText: "Deep part" })).toBeInViewport();
  complete("A text match in another Page opens that Page at the match's heading");

  stage = "Go to's empty field: the Project's Pages, then Recent";
  const projectTitle = `Go to project ${Date.now()}`;
  const { project_id: groupProject } = await tool(a, "create_project", {
    title: projectTitle,
    nonce: crypto.randomUUID(),
  });
  const projectPages = [];
  for (let at = 1; at <= 7; at++) {
    const made = await tool(a, "create_page", {
      title: `Project note ${at}`,
      markdown: `Project note ${at}.`,
      project_id: groupProject,
      nonce: crypto.randomUUID(),
    });
    fixtures.push(made.page_id);
    projectPages.push(made.page_id);
  }
  await openPage(a, projectPages[0], "Project note 1.");
  await a.getByRole("button", { name: /^Go to, / }).click();
  const inGroup = goTo.getByRole("group", { name: `In ${projectTitle}` });
  // Five of the Project's Pages, newest first, then Show all.
  await expect(inGroup.locator("a.picker-page")).toHaveCount(5);
  await expect(inGroup.locator("a.picker-page").first()).toContainText("Project note 7");
  await expect(inGroup.getByRole("option", { name: "Show all 7 Pages" })).toBeVisible();
  await expect(inGroup.getByRole("option", { name: `Open Project ${projectTitle}` })).toBeVisible();
  // Recent holds the account's other Pages, none of the Project's, and the
  // panel never lists every Page or Project.
  const recentGroup = goTo.getByRole("group", { name: "Recent" });
  await expect(recentGroup.locator("a.picker-page").first()).toBeVisible();
  assert.ok((await recentGroup.locator("a.picker-page").count()) <= 5, "Recent shows five at most");
  await expect(recentGroup).not.toContainText("Project note");
  await expect(recentGroup.locator(".menu-detail").first()).toHaveText(/^Your items · /);
  await expect(goTo.getByRole("group", { name: "Pages", exact: true })).toHaveCount(0);
  await expect(goTo.getByRole("group", { name: "Projects", exact: true })).toHaveCount(0);
  await expect(goTo.getByText("Loading every Page…")).toHaveCount(0);
  assert.ok((await goTo.getByRole("option").count()) <= 13, "the resting list stays small");
  await a.screenshot({ path: `${output}/go-to-resting.png` });
  report.screenshots.push(`${output}/go-to-resting.png`);
  await inGroup.getByRole("option", { name: "Show all 7 Pages" }).click();
  await expect(inGroup.locator("a.picker-page")).toHaveCount(7);
  await expect(inGroup.locator("a.picker-page").nth(5)).toBeFocused();
  await expect(inGroup.locator('a[aria-current="page"]')).toContainText("Project note 1");
  await inGroup.getByRole("option", { name: `Open Project ${projectTitle}` }).click();
  await expect(goTo).toHaveCount(0);
  await expect(a).toHaveURL(new RegExp(`/project/${groupProject}(/[A-Za-z0-9_-]+)?\\?doc=1$`));
  complete("Go to's empty field lists the Project's Pages and Recent, a few rows each");

  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = { stage, message: String(error?.message ?? error).slice(0, 2000) };
  if (a) await a.screenshot({ path: `${output}/failure.png` }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (a)
    for (const pageId of fixtures)
      try {
        const current = await read(a, pageId);
        await tool(a, "delete_page", {
          page_id: pageId,
          revision: current.revision,
          nonce: crypto.randomUUID(),
        });
        await purgeTrashedFixture(
          (operation, args) => tool(a, operation, args),
          pageId,
          () => ({ nonce: crypto.randomUUID() }),
        );
      } catch (error) {
        report.errors.push(`cleanup ${pageId}: ${String(error?.message ?? error).slice(0, 200)}`);
      }
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  await browser.close();
  console.log(JSON.stringify(report, null, 2));
}
