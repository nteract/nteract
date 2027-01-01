// Local OIDC + real MCP + two native browser peers. Never uses live credentials.
// Run against the built local Pages fixture; this script does not start servers.
import { smokeOutput, localSmokeOrigin, launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { caretAndQuoteAttached } from "./presence-expectations.mjs";
import { purgeTrashedFixture } from "./purge-fixture.mjs";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN || "http://localhost:9896");
const output = await smokeOutput("/tmp/pages-presence-browser");
const browser = await launchSmokeBrowser({ isolateNetwork: true });
const report = { origin, completed: [], errors: [], screenshots: [] };
const leases = [];
let a,
  b,
  pageId,
  stage = "local OIDC sign-in";
const driver = "Presence QA agent";
const anchorText = "shared passage 🌳";
const selectionText = "Second writer selects this 🌊 passage";
const content = (page) => page.locator("wg-content").first();
const activity = (page) => page.locator(".page-activity");
const popover = (page) => page.locator(".activity-popover");
const redact = (value) =>
  leases.reduce((text, lease) => text.replaceAll(lease.lease_token, "[lease]"), String(value));
function complete(name) {
  report.completed.push(name);
  console.log("PASS " + name);
}

async function rawMcp(page, name, args = {}) {
  // Same-origin fetch supplies the real browser session cookie. No bearer key,
  // storageState, retry authority, or private lease is written to the report.
  return page.evaluate(
    async ({ name, args, driver }) => {
      const response = await fetch("/mcp", {
        method: "POST",
        credentials: "same-origin",
        signal: AbortSignal.timeout(15000),
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-Pages-Driver": driver,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: crypto.randomUUID(),
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      if (!response.ok) throw Error(`${name}: HTTP ${response.status}`);
      const envelope = await response.json();
      if (envelope.error) throw Error(`${name}: JSON-RPC error ${envelope.error.code}`);
      const result = envelope.result;
      const text = result?.content?.find((entry) => entry.type === "text")?.text;
      if (typeof text !== "string") throw Error(`${name}: missing MCP text result`);
      return { isError: result.isError === true, data: JSON.parse(text) };
    },
    { name, args, driver },
  );
}
async function mcp(page, name, args = {}) {
  const result = await rawMcp(page, name, args);
  if (result.isError) throw Error(`${name}: tool error ${result.data.code ?? "unspecified"}`);
  return result.data;
}
async function rawApiTool(page, operation, args = {}) {
  return page.evaluate(
    async ({ operation, args, driver }) => {
      const response = await fetch("/api/tools", {
        method: "POST",
        credentials: "same-origin",
        signal: AbortSignal.timeout(15000),
        headers: {
          "Content-Type": "application/json",
          "X-Pages-Driver": driver,
        },
        body: JSON.stringify({ operation, arguments: args }),
      });
      const data = await response.json();
      return { isError: !response.ok, status: response.status, data };
    },
    { operation, args, driver },
  );
}
async function apiTool(page, operation, args = {}) {
  const result = await rawApiTool(page, operation, args);
  if (result.isError)
    throw Error(`${operation}: HTTP ${result.status} ${result.data.code ?? "unspecified"}`);
  return result.data;
}
const read = () => mcp(a, "read_page", { page_id: pageId, projection: "markdown" });
const presence = () => apiTool(a, "read_page_presence", { page_id: pageId });
async function mutate(name, args) {
  return mcp(a, name, {
    ...args,
    nonce: crypto.randomUUID(),
  });
}
async function update(lease, fields) {
  return apiTool(a, "report_page_progress", {
    page_id: pageId,
    progress_id: lease.progress_id,
    lease_token: lease.lease_token,
    ...fields,
  });
}
async function signIn() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  context.setDefaultTimeout(10000);
  context.setDefaultNavigationTimeout(20000);
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(redact(error.message).slice(0, 1000)));
  await page.goto(origin + "/api/auth/login", { waitUntil: "domcontentloaded" });
  await expect(page.locator(".account-actions")).toBeVisible({
    timeout: 20000,
  });
  const session = await page.evaluate(async () => (await fetch("/api/auth/session")).json());
  assert.ok(session.identity && session.canWrite, "local OIDC session can edit");
  return page;
}
async function selectText(page, text, collapse = false) {
  await content(page).focus();
  await content(page).evaluate(
    (element, { text, collapse }) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          return node.parentElement.closest(
            ".peer-caret,.wordgard-widget,.wordgard-diagram-actions,select,button",
          )
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT;
        },
      });
      const nodes = [];
      let source = "",
        node;
      while ((node = walker.nextNode())) {
        nodes.push({ node, start: source.length });
        source += node.textContent;
      }
      const start = source.indexOf(text);
      if (start < 0) throw Error("Selection fixture text is missing");
      const at = (offset, starting = false) => {
        const entry = nodes.find(
          ({ node, start }) =>
            offset >= start &&
            (starting ? offset < start + node.length : offset <= start + node.length),
        );
        if (!entry) throw Error("Selection fixture offset is missing");
        return [entry.node, offset - entry.start];
      };
      const range = document.createRange();
      range.setStart(...at(start, true));
      range.setEnd(...at(start + text.length));
      if (collapse) range.collapse(false);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    },
    { text, collapse },
  );
  await expect
    .poll(() => page.evaluate(() => getSelection().toString()))
    .toBe(collapse ? "" : text);
}
async function selectionPosition(page) {
  return content(page).evaluate((element) => {
    const selection = element.closest(".wordgard-document").wg.state.selection;
    return {
      anchor: selection.anchor,
      focus: selection.head,
      collapsed: selection.anchor === selection.head,
    };
  });
}
const pageMenu = (page) => page.getByRole("button", { name: "More page actions", exact: true });
// On a phone (narrow and touch) activity lives under the header's ⋯ menu.
async function openActivity(page) {
  if (await pageMenu(page).isVisible()) {
    if (!(await popover(page).isVisible())) {
      await pageMenu(page).click();
      await page.getByRole("menuitem", { name: /^Activity, \d+ active sessions?$/ }).click();
    }
  } else {
    await expect(activity(page)).toBeVisible();
    const details = activity(page).locator("details");
    if (!(await details.evaluate((element) => element.open)))
      await details.locator("summary").click();
  }
  await expect(popover(page)).toBeVisible();
}
async function withinViewport(locator, label) {
  const bounds = await locator.boundingBox();
  const viewport = locator.page().viewportSize();
  assert.ok(
    bounds &&
      bounds.x >= 0 &&
      bounds.y >= 0 &&
      bounds.x + bounds.width <= viewport.width + 1 &&
      bounds.y + bounds.height <= viewport.height + 1,
    `${label} stays within the viewport: ${JSON.stringify({ bounds, viewport })}`,
  );
}
async function setTheme(page, mode) {
  const account = page.locator(".account-actions");
  if (!(await account.evaluate((element) => element.open)))
    await account.locator("summary").click();
  await expect(account.locator(".account-name")).toHaveAttribute("title", "dev@localhost");
  await expect(account).not.toContainText("dev@localhost");
  await account
    .getByRole("button", { name: mode === "dark" ? "Dark" : "Light", exact: true })
    .click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
  await account.locator("summary").click();
}

try {
  a = await signIn();
  b = await signIn();
  stage = "one scratch Page through real MCP";
  const fixture = await mutate("create_page", {
    title: "Local progress and presence QA " + Date.now(),
    markdown: [
      "Writer one keeps the opening caret.",
      selectionText + ".",
      ...Array.from(
        { length: 9 },
        (_, index) =>
          `Context paragraph ${index + 1}. Enough space to verify passage navigation without moving an editing caret.`,
      ),
      `Agent target: investigate the ${anchorText} carefully.`,
      "## Closing notes",
      "The last word.",
    ].join("\n\n"),
  });
  pageId = fixture.page_id;
  report.fixture = pageId;
  for (const page of [a, b]) {
    await page.goto(origin + "/p/" + pageId, { waitUntil: "domcontentloaded" });
    await expect(content(page)).toContainText(anchorText, { timeout: 20000 });
  }
  complete(stage);

  stage = "two authenticated browser selections are readable through MCP";
  await selectText(a, "opening caret", true);
  await selectText(b, selectionText);
  // Wait for the asserted state, not a count: b's focus caret is attached
  // before its range selection arrives.
  await expect
    .poll(async () => caretAndQuoteAttached((await presence()).participants, selectionText), {
      timeout: 15000,
    })
    .toBe(true);
  let observed = await presence();
  assert.equal(new Set(observed.participants.map((peer) => peer.peer_id)).size, 2);
  assert.ok(observed.participants.some((peer) => peer.selection.kind === "caret"));
  assert.ok(observed.participants.some((peer) => peer.selection.quote === selectionText));
  assert.ok(observed.participants.every((peer) => typeof peer.principal === "string"));
  complete(stage);

  stage = "two same-account agent leases appear and update independently without document writes";
  const baseline = await mcp(a, "read_page", {
    page_id: pageId,
    search: [anchorText],
    context_nodes: 0,
  });
  const targetNode = baseline.nodes[0].node_id;
  assert.ok(targetNode);
  const first = await apiTool(a, "report_page_progress", {
    page_id: pageId,
    message: "Checking the shared passage",
    targets: [{ node_id: targetNode, match_text: anchorText }],
    revision: baseline.revision,
  });
  assert.equal(typeof first.lease_token, "string");
  leases.push(first);
  const second = await apiTool(a, "report_page_progress", {
    page_id: pageId,
    message: "Reviewing the introduction",
  });
  assert.equal(typeof second.lease_token, "string");
  leases.push(second);
  assert.notEqual(first.progress_id, second.progress_id);
  assert.ok(
    first.lease_token !== second.lease_token,
    "separate agents receive separate private leases",
  );
  assert.equal(first.principal, second.principal);
  assert.equal(first.driver, second.driver);
  for (const page of [a, b]) {
    await openActivity(page);
    await expect(popover(page)).toContainText(first.message);
    await expect(popover(page)).toContainText(second.message);
    await expect(popover(page)).toContainText(driver);
    await expect(popover(page)).toContainText("on behalf of");
  }
  await update(first, { message: "Checking sources beside the passage" });
  await expect(popover(b)).toContainText("Checking sources beside the passage");
  const denied = await rawApiTool(a, "report_page_progress", {
    page_id: pageId,
    progress_id: first.progress_id,
    lease_token: second.lease_token,
    message: "Must not replace another agent",
  });
  assert.equal(denied.isError, true, "one agent cannot update another agent's lease");
  observed = await presence();
  assert.equal(observed.progress.length, 2);
  assert.ok(
    !JSON.stringify(observed).includes(first.lease_token),
    "presence reads omit lease secrets",
  );
  assert.ok(
    !JSON.stringify(observed).includes(second.lease_token),
    "presence reads omit every lease secret",
  );
  assert.deepEqual(
    (await read()).revision,
    baseline.revision,
    "presence and progress do not create history",
  );
  complete(stage);

  stage = "Show passage scrolls without relocating the browser editing caret";
  await selectText(a, "opening caret", true);
  await openActivity(a);
  const beforeReveal = await selectionPosition(a);
  assert.ok(beforeReveal?.collapsed, "fixture has a real collapsed editing selection");
  await popover(a)
    .getByRole("button", { name: new RegExp("Show passage.*shared passage", "s") })
    .click();
  await expect(
    a.locator(`.agent-progress-passage[data-progress-id="${first.progress_id}"]`).first(),
  ).toBeInViewport();
  assert.deepEqual(
    await selectionPosition(a),
    beforeReveal,
    "passage navigation preserves the user's insertion position",
  );
  assert.deepEqual((await read()).revision, baseline.revision);
  complete(stage);

  stage = "progress anchor follows a real human edit before the passage";
  const originalTarget = (await presence()).progress.find(
    (entry) => entry.progress_id === first.progress_id,
  ).targets[0];
  const insertion = " still here";
  // Presence offsets are relative to the target node. Insert before the quote in that node.
  await selectText(a, "Agent target:", true);
  await a.keyboard.insertText(insertion);
  await expect(content(b)).toContainText("Agent target:" + insertion);
  // The host attests writer a's actor from its signed commit, so b underlines
  // the received text in a's color and names them.
  const underline = b.locator(".remote-edit", { hasText: "still here" }).first();
  await expect(underline).toHaveAttribute("title", /^Edited by (?!a collaborator)/);
  await expect(underline).toHaveAttribute("style", /--peer-color:/);
  await expect
    .poll(
      async () => {
        const target = (await presence()).progress.find(
          (entry) => entry.progress_id === first.progress_id,
        )?.targets[0];
        return target?.start_utf16;
      },
      { timeout: 15000 },
    )
    .toBe(originalTarget.start_utf16 + insertion.length);
  let edited = await read();
  observed = await presence();
  // Presence names no revision; it follows the Page as it is now.
  assert.equal(observed.revision, undefined);
  assert.equal(
    observed.progress.find((entry) => entry.progress_id === first.progress_id).targets[0].quote,
    anchorText,
  );
  complete(stage);

  stage = "activity popover in regular light and dark at wide and phone widths";
  for (const mode of ["light", "dark"]) {
    await setTheme(a, mode);
    for (const width of [1280, 390]) {
      await update(first, {});
      await update(second, {});
      await a.setViewportSize({ width, height: 900 });
      await a.evaluate(() => scrollTo(0, 0));
      await openActivity(a);
      await expect(popover(a)).toContainText("Checking sources beside the passage");
      const bounds = await popover(a).boundingBox();
      assert.ok(
        bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1,
        "activity stays within viewport",
      );
      assert.equal(
        await a.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      );
      const file = `activity-${mode}-${width}.png`;
      await a.screenshot({ path: output + "/" + file, fullPage: true });
      report.screenshots.push(file);
    }
  }
  assert.deepEqual(
    (await read()).revision,
    edited.revision,
    "theme, navigation and renewal create no history",
  );
  complete(stage);

  stage = "phone header: Share and activity live under ⋯ at 390px; 1280px is unchanged";
  await update(first, {});
  await update(second, {});
  const phoneContext = await browser.newContext({
    storageState: await a.context().storageState(),
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "light",
  });
  phoneContext.setDefaultTimeout(10000);
  const phone = await phoneContext.newPage();
  phone.on("pageerror", (error) => report.errors.push(redact(error.message).slice(0, 1000)));
  await phone.goto(origin + "/p/" + pageId, { waitUntil: "domcontentloaded" });
  await expect(content(phone)).toContainText(anchorText, { timeout: 20000 });
  // The theme follows the account's stored choice; the phone shots are light.
  await setTheme(phone, "light");
  const more = pageMenu(phone);
  await expect(more).toBeVisible();
  await expect(more).toHaveAttribute("aria-haspopup", "menu");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  // Agents are at work, so ⋯ carries the activity dot.
  await expect(more.locator(".page-menu-indicator")).toBeVisible();
  const target = await more.boundingBox();
  assert.ok(target.width >= 44 && target.height >= 44, JSON.stringify(target));
  await expect(phone.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
  await expect(activity(phone)).toHaveCount(0);
  await expect(phone.getByLabel("Document actions", { exact: true })).toHaveCount(0);
  await expect(phone.getByRole("button", { name: "Comments", exact: true })).toBeVisible();
  await expect(phone.locator(".document-status .save-status--dot")).toHaveCount(1);
  // One header row: the switcher, Comments, ⋯ and Account share it, and the
  // title follows it with no empty row between.
  const layout = await phone.evaluate(() => {
    const box = (selector) => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height };
    };
    return {
      header: box(".app-header"),
      controls: [
        ".document-switcher",
        ".comments-toggle",
        ".page-menu-button",
        ".account-actions summary",
      ].map((selector) => ({ selector, ...box(selector) })),
      title: box(".document-title"),
      rootHeight: getComputedStyle(document.documentElement).getPropertyValue(
        "--page-header-height",
      ),
    };
  });
  assert.ok(layout.header.height <= 56, JSON.stringify(layout));
  assert.equal(layout.rootHeight.trim(), "48px", JSON.stringify(layout));
  const centers = layout.controls.map(({ top, height }) => top + height / 2);
  assert.ok(Math.max(...centers) - Math.min(...centers) <= 4, JSON.stringify(layout));
  for (const control of layout.controls)
    assert.ok(control.height >= 44, `${control.selector} is a 44px target: ${control.height}`);
  assert.ok(
    layout.title.top >= layout.header.bottom && layout.title.top - layout.header.bottom < 40,
    `the title follows the header: ${JSON.stringify(layout)}`,
  );
  await phone.screenshot({ path: output + "/phone-header-closed.png" });
  report.screenshots.push("phone-header-closed.png");

  await more.tap();
  const phoneMenu = phone.getByRole("menu", { name: "More page actions" });
  await expect(phoneMenu).toBeVisible();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(phoneMenu.getByRole("menuitem", { name: "Share", exact: true })).toBeFocused();
  const entries = await phoneMenu
    .getByRole("menuitem")
    .evaluateAll((items) =>
      items.map((item) => item.getAttribute("aria-label") ?? item.textContent.trim()),
    );
  assert.equal(entries[0], "Share");
  assert.match(entries[1], /^Activity, \d+ active sessions?$/);
  for (const name of ["Show formatting", "Copy link", "Copy as Markdown", "Move to Trash"])
    assert.ok(entries.includes(name), `${name} is under ⋯: ${entries}`);
  await withinViewport(phoneMenu, "the ⋯ menu");
  await phone.screenshot({ path: output + "/phone-header-open.png" });
  report.screenshots.push("phone-header-open.png");

  await phone.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.copiedMarkdown = text;
        },
      },
    });
  });
  await phoneMenu.getByRole("menuitem", { name: "Copy as Markdown" }).tap();
  await expect(phoneMenu).toHaveCount(0);
  await expect.poll(() => phone.evaluate(() => window.copiedMarkdown)).toContain(anchorText);
  await more.tap();
  await phoneMenu.getByRole("menuitem", { name: "Share", exact: true }).tap();
  await expect(phoneMenu).toHaveCount(0);
  const share = phone.getByRole("dialog", { name: "Share Page" });
  await expect(share).toBeVisible();
  await expect(share).toBeFocused();
  await withinViewport(share, "Share");
  await expect(share.getByText("Copy as Markdown")).toHaveCount(0);
  // Rotating past the phone breakpoint keeps the open panel and its draft.
  const inviteEmail = share.getByRole("textbox", { name: "Add a person" });
  await inviteEmail.fill("rotation@example.com");
  await share.getByRole("combobox", { name: "Access" }).selectOption("editor");
  await phone.setViewportSize({ width: 700, height: 390 });
  await expect(more).toHaveCount(0);
  await expect(phone.getByRole("button", { name: "Share", exact: true })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(share).toBeVisible();
  await expect(inviteEmail).toHaveValue("rotation@example.com");
  await expect(inviteEmail).toBeFocused();
  await expect(share.getByRole("combobox", { name: "Access" })).toHaveValue("editor");
  await phone.setViewportSize({ width: 390, height: 844 });
  await expect(more).toBeVisible();
  await expect(inviteEmail).toHaveValue("rotation@example.com");
  await inviteEmail.fill("");
  // Share opened from the keyboard on the wide layout: its button has focus
  // and leaves with the phone layout, so focus moves into the panel.
  await phone.keyboard.press("Escape");
  await expect(share).toHaveCount(0);
  await phone.setViewportSize({ width: 700, height: 390 });
  const wideShare = phone.getByRole("button", { name: "Share", exact: true });
  await wideShare.focus();
  await phone.keyboard.press("Enter");
  await expect(share).toBeVisible();
  await expect(wideShare).toBeFocused();
  await phone.setViewportSize({ width: 390, height: 844 });
  await expect(more).toBeVisible();
  await expect(share).toBeVisible();
  await expect(share).toBeFocused();
  await phone.keyboard.press("Escape");
  await expect(share).toHaveCount(0);
  await expect(more).toBeFocused();

  await openActivity(phone);
  const phoneActivity = phone.getByRole("dialog", { name: "Page activity" });
  await expect(phoneActivity).toContainText("Checking sources beside the passage");
  await expect(phoneActivity).toContainText("Reviewing the introduction");
  await expect(phoneActivity).toContainText(driver);
  await withinViewport(phoneActivity, "activity");
  await phone.screenshot({ path: output + "/phone-activity.png" });
  report.screenshots.push("phone-activity.png");
  // A tap on the Page below the panel closes it.
  await phone.touchscreen.tap(195, 800);
  await expect(phoneActivity).toHaveCount(0);

  // With a tall keyboard the menu stays above it and scrolls. Emulation has
  // no software keyboard, so set the visible height the tracker would publish.
  await phone.evaluate(() => document.documentElement.style.setProperty("--vv-height", "240px"));
  await more.tap();
  await expect(phoneMenu).toBeVisible();
  const fit = await phoneMenu.evaluate((element) => ({
    bottom: Math.round(element.getBoundingClientRect().bottom),
    scrolls: element.scrollHeight > element.clientHeight,
  }));
  assert.ok(fit.bottom <= 240 && fit.scrolls, JSON.stringify(fit));
  await phone.touchscreen.tap(195, 800);
  await expect(phoneMenu).toHaveCount(0);
  await phone.evaluate(() => document.documentElement.style.removeProperty("--vv-height"));

  // Editing: tapping a line low on the screen brings the formatting bar up on
  // top of it. The caret moves clear of the bar before anything is typed, and
  // typing on a line the bar covers scrolls the Page the same way.
  const caretAndBar = () =>
    phone.evaluate(() => {
      const range = getSelection().getRangeAt(0);
      const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      return {
        caret: Math.round(rect.bottom),
        bar: Math.round(document.querySelector(".mobile-bar").getBoundingClientRect().top),
      };
    });
  const clearOfBar = () =>
    expect
      .poll(async () => {
        const { caret, bar } = await caretAndBar();
        return caret <= bar;
      })
      .toBe(true);
  const low = phone.locator("wg-content p", { hasText: "Context paragraph 9." });
  // Closing the panel above can hand focus back to the editor, which shows the
  // bar. Leave the editor until it stays away.
  await expect(async () => {
    await phone.evaluate(() => document.activeElement?.blur());
    await phone.waitForTimeout(300);
    await expect(phone.locator(".mobile-bar")).toHaveCount(0, { timeout: 100 });
  }).toPass({ timeout: 15000 });
  const lowLine = await low.evaluate((paragraph) => {
    document
      .querySelector("main.workspace.document")
      .scrollBy(0, paragraph.getBoundingClientRect().top - innerHeight + 34);
    const rect = paragraph.getBoundingClientRect();
    return { x: rect.left + 24, y: rect.top + 12, height: innerHeight };
  });
  // The bar is 45px tall, so this line sits where it is about to appear.
  assert.ok(lowLine.y > lowLine.height - 45 && lowLine.y < lowLine.height, JSON.stringify(lowLine));
  await phone.touchscreen.tap(lowLine.x, lowLine.y);
  await expect(phone.locator(".mobile-bar")).toBeVisible();
  await clearOfBar();
  await phone.screenshot({ path: output + "/phone-bar-editing.png" });
  report.screenshots.push("phone-bar-editing.png");

  // Every action fits on the narrowest phones.
  for (const width of [375, 320]) {
    await phone.setViewportSize({ width, height: 667 });
    const right = await phone
      .locator(".mobile-bar")
      .getByRole("button", { name: /^Comment/ })
      .evaluate((button) => button.getBoundingClientRect().right);
    assert.ok(right <= width, `Comment ends at ${right}px on a ${width}px screen`);
  }
  await phone.setViewportSize({ width: 390, height: 844 });

  // Let the last settle pass, then put the caret's line behind the bar.
  await phone.waitForTimeout(300);
  const above = await caretAndBar();
  await phone.evaluate(
    ({ caret, bar }) =>
      document.querySelector("main.workspace.document").scrollBy(0, caret - bar - 10),
    above,
  );
  const behind = await caretAndBar();
  assert.ok(behind.caret > behind.bar, `the bar covers the caret: ${JSON.stringify(behind)}`);
  await phone.keyboard.insertText("!");
  await clearOfBar();

  // Go to leaves the editor, so the keyboard closes, and opens without raising
  // it again. Comments, Share and ⋯ open from there.
  const goTo = phone.getByRole("dialog", { name: "Go to" });
  const openGoTo = async () => {
    const paragraph = phone.locator("wg-content p", { hasText: "Context paragraph 3." });
    // Clear of the header, which a tap scrolled only just into view can land under.
    await paragraph.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await paragraph.tap();
    // A second tap on the same spot selects the word, and a selection's bar
    // has no Go to.
    await phone.keyboard.press("End");
    await phone.locator(".mobile-bar").getByRole("button", { name: "Go to" }).tap();
    await expect(goTo).toBeVisible();
  };
  await openGoTo();
  await expect(phone.locator(".mobile-bar")).toHaveCount(0);
  assert.equal(
    await phone.evaluate(() => document.activeElement?.matches("input, [contenteditable]")),
    false,
    "nothing that raises a keyboard has focus",
  );
  // Focus starts on the close button. The field is before it in the tab
  // order, as it is on screen.
  await expect(goTo.getByRole("button", { name: "Close Go to" })).toBeFocused();
  await phone.keyboard.press("Shift+Tab");
  await expect(goTo.getByRole("combobox")).toBeFocused();
  // Closing it leaves focus on the header's switcher: the bar's own Go to
  // button went away with the editor's focus.
  await phone.keyboard.press("Escape");
  await expect(goTo).toHaveCount(0);
  await expect(phone.locator(".app-header .document-switcher")).toBeFocused();
  await openGoTo();
  // A heading jumps there, and again after scrolling away from it.
  const closing = () =>
    phone
      .locator("wg-content")
      .getByRole("heading", { name: "Closing notes" })
      .evaluate((element) => Math.round(element.getBoundingClientRect().top));
  await phone.evaluate(() => document.querySelector("main.workspace.document").scrollTo(0, 0));
  assert.ok((await closing()) > 844, "the heading starts below the screen");
  await goTo.getByRole("option", { name: "Closing notes" }).tap();
  await expect(goTo).toHaveCount(0);
  await expect.poll(closing).toBeLessThan(800);
  await phone.waitForTimeout(600);
  const landed = await closing();
  await phone.evaluate(() => document.querySelector("main.workspace.document").scrollTo(0, 0));
  await openGoTo();
  await goTo.getByRole("option", { name: "Closing notes" }).tap();
  await expect.poll(closing).toBe(landed);
  await openGoTo();
  await phone.screenshot({ path: output + "/phone-go-to.png" });
  report.screenshots.push("phone-go-to.png");
  await goTo.getByRole("option", { name: /^Comments/ }).tap();
  await expect(goTo).toHaveCount(0);
  await expect(phone.locator("#page-comments")).toBeVisible();
  await phone
    .locator("#page-comments")
    .getByRole("button", { name: /^Close/ })
    .tap();
  await openGoTo();
  await goTo.getByRole("option", { name: "Share" }).tap();
  await expect(phone.locator(".share-overview")).toBeVisible();
  await phone.keyboard.press("Escape");
  await openGoTo();
  // The sheet starts with its field, and New Page stays at its foot.
  const sheetBoxes = await goTo.evaluate((dialog) => {
    const top = (selector) => dialog.querySelector(selector).getBoundingClientRect().top;
    return {
      sheet: dialog.getBoundingClientRect().top,
      field: top(".picker-search"),
      actions: top(".go-to-actions"),
      footer: dialog.querySelector(".picker-footer").getBoundingClientRect().bottom,
      screen: innerHeight,
    };
  });
  assert.ok(
    sheetBoxes.field - sheetBoxes.sheet < 24 && sheetBoxes.field < sheetBoxes.actions,
    `the field is not the sheet's first row: ${JSON.stringify(sheetBoxes)}`,
  );
  assert.ok(
    sheetBoxes.footer <= sheetBoxes.screen + 1 && sheetBoxes.footer > sheetBoxes.screen - 60,
    `the footer is not at the foot of the sheet: ${JSON.stringify(sheetBoxes)}`,
  );
  // The footer holds the home indicator's space itself, so it clears the
  // indicator wherever the sheet is scrolled.
  const inset = await goTo.evaluate((dialog) => {
    document.documentElement.style.setProperty("--safe-area-bottom", "34px");
    const padding = (selector) => getComputedStyle(dialog.querySelector(selector)).paddingBottom;
    const footer = dialog.querySelector(".picker-footer");
    const result = {
      footer: padding(".picker-footer"),
      content: padding(".picker-content"),
      lastControl: Math.max(
        ...[...footer.querySelectorAll("a, button")].map(
          (element) => element.getBoundingClientRect().bottom,
        ),
      ),
      screen: innerHeight,
    };
    document.documentElement.style.removeProperty("--safe-area-bottom");
    return result;
  });
  assert.ok(
    inset.footer === "42px" && inset.content === "0px" && inset.lastControl <= inset.screen - 34,
    `the footer does not clear the home indicator: ${JSON.stringify(inset)}`,
  );
  // Escape on the page actions closes the sheet, and it opens on its list
  // again with focus on a control.
  await goTo.getByRole("option", { name: "More page actions" }).tap();
  await phone.keyboard.press("Escape");
  await expect(goTo).toHaveCount(0);
  await openGoTo();
  await expect(goTo.getByRole("combobox")).toBeVisible();
  await expect(goTo.getByRole("button", { name: "Close Go to" })).toBeFocused();
  // More stays in the sheet: the page actions take the place of the search.
  await goTo.getByRole("option", { name: "More page actions" }).tap();
  await expect(goTo.getByRole("button", { name: "Copy link" })).toBeVisible();
  await expect(goTo.getByRole("combobox")).toHaveCount(0);
  await expect(phone.getByRole("menu", { name: "More page actions" })).toHaveCount(0);
  await phone.screenshot({ path: output + "/phone-go-to-more.png" });
  report.screenshots.push("phone-go-to-more.png");
  await goTo.getByRole("button", { name: "Back to Go to" }).tap();
  await expect(goTo.getByRole("option", { name: "More page actions" })).toBeFocused();
  await goTo.getByRole("button", { name: "Close Go to" }).tap();
  await expect(goTo).toHaveCount(0);

  // Editing: typing on a line the header covers scrolls the Page so the
  // caret clears the header (Wordgard coveredMargins).
  const caretTop = () =>
    phone.evaluate(() => {
      const range = getSelection().getRangeAt(0);
      const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      return {
        caret: Math.round(rect.top),
        header: Math.round(document.querySelector(".app-header").getBoundingClientRect().bottom),
        scrollY: Math.round(document.querySelector("main.workspace.document").scrollTop),
      };
    });
  await phone.locator("wg-content p", { hasText: "Context paragraph 3." }).tap();
  await expect(phone.locator(".mobile-bar")).toBeVisible();
  // For 100 ms after a touch, Wordgard places the caret from the finger's
  // position on screen. Scrolling sooner moves the caret to the line that is
  // now under that point.
  await phone.waitForTimeout(150);
  const placed = await caretTop();
  await phone.evaluate(
    ({ caret, header }) =>
      document.querySelector("main.workspace.document").scrollBy(0, caret - header + 30),
    placed,
  );
  const covered = await caretTop();
  assert.ok(
    covered.caret < covered.header,
    `the header covers the caret: ${JSON.stringify(covered)}`,
  );
  await phone.keyboard.insertText("!");
  await expect
    .poll(async () => {
      const position = await caretTop();
      return position.caret >= position.header && position.scrollY < covered.scrollY;
    })
    .toBe(true);
  // The typed character is this stage's only edit; wait for the host to have it.
  const typed = await phone
    .locator("wg-content p", { hasText: "Context paragraph 3." })
    .textContent();
  await expect
    .poll(async () => (await read()).blocks.some((block) => block.markdown.includes(typed)), {
      timeout: 15000,
    })
    .toBe(true);
  edited = await read();
  await phone.screenshot({ path: output + "/phone-header-editing.png" });
  report.screenshots.push("phone-header-editing.png");
  await phoneContext.close();

  await a.setViewportSize({ width: 1280, height: 900 });
  await expect(pageMenu(a)).toHaveCount(0);
  await expect(a.getByLabel("Document actions", { exact: true })).toBeVisible();
  await expect(activity(a)).toBeVisible();
  const desktopShare = a.getByRole("button", { name: "Share", exact: true });
  await desktopShare.click();
  await expect(a.getByRole("dialog", { name: "Share Page" })).toBeVisible();
  await a.keyboard.press("Escape");
  await expect(a.getByRole("dialog", { name: "Share Page" })).toHaveCount(0);
  await expect(desktopShare).toBeFocused();
  await a.evaluate(() => document.activeElement.blur());
  await a.mouse.move(0, 400);
  await expect(a.locator(".document-status [role=status]")).toHaveAttribute(
    "aria-label",
    "All changes saved",
    { timeout: 15000 },
  );
  await a.locator(".app-header").screenshot({ path: output + "/desktop-header.png" });
  report.screenshots.push("desktop-header.png");
  await openActivity(a);
  complete(stage);

  stage = "clearing one lease preserves the other; clearing both removes their highlights";
  await update(first, { clear: true });
  await expect
    .poll(async () => (await presence()).progress.map((entry) => entry.progress_id))
    .toEqual([second.progress_id]);
  await expect(popover(a)).not.toContainText("Checking sources beside the passage");
  await expect(a.locator(".agent-progress-passage")).toHaveCount(0);
  await update(second, { clear: true });
  await expect.poll(async () => (await presence()).progress.length).toBe(0);
  for (const page of [a, b]) await expect(page.locator(".agent-progress-passage")).toHaveCount(0);
  assert.deepEqual(
    (await read()).revision,
    edited.revision,
    "clearing progress leaves document history intact",
  );
  assert.deepEqual(report.errors, [], "no unhandled browser errors");
  complete(stage);
  report.result = "pass";
} catch (error) {
  report.result = "fail";
  report.stage = stage;
  report.failure = redact(error.stack ?? error);
  for (const [name, page] of [
    ["a", a],
    ["b", b],
  ])
    if (page)
      await page
        .screenshot({ path: output + `/failure-${name}.png`, fullPage: true })
        .catch(() => {});
  console.error("FAIL " + stage + "\n" + report.failure);
  process.exitCode = 1;
} finally {
  // Only this run's scratch Page is eligible for cleanup, including after failure.
  if (a && pageId) {
    for (const lease of leases) await update(lease, { clear: true }).catch(() => {});
    try {
      const current = await read();
      await mutate("delete_page", { page_id: pageId, revision: current.revision });
      await purgeTrashedFixture(
        (name, args) => mcp(a, name, args),
        pageId,
        async () => {
          await mcp(a, "list_pages");
          return {
            nonce: crypto.randomUUID(),
          };
        },
      );
      report.cleanedUp = true;
    } catch (error) {
      report.cleanedUp = false;
      report.cleanupFailure = redact(error.message);
      process.exitCode = 1;
    }
  }
  await writeFile(output + "/report.json", JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
