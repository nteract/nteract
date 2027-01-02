// Runs on the local OIDC fixture and its disposable local storage.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { defaultStarterIds, starters } from "../shared/starter-pages.ts";
import { starterContent } from "../shared/starter-content.ts";
import { api, launchSmokeBrowser, restartHost, signIn, smokeEnv, tool } from "./smoke-harness.ts";

const { origin, output } = await smokeEnv({ requireOrigin: true });
const browser = await launchSmokeBrowser();
try {
  const owner = await signIn(browser, origin, "dev@localhost");
  const other = await signIn(browser, origin, "bob@localhost");

  // The steps and both actions show while the starter list is on its way, with
  // a skeleton in the examples' place.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await other.route("**/api/starters", async (route) => {
    await held;
    await route.continue();
  });
  await other.goto(origin + "/pages");
  const waiting = other.getByRole("region", { name: "Get started" });
  await expect(waiting.getByRole("link", { name: "Connect your agent" })).toBeVisible();
  await expect(waiting.getByRole("button", { name: "Blank Page" })).toBeEnabled();
  await expect(waiting.locator(".get-started-preview .nb-skeleton").first()).toBeVisible();
  await expect(waiting.getByRole("tab")).toHaveCount(0);
  for (const scheme of ["light", "dark"]) {
    await other.emulateMedia({ colorScheme: scheme });
    await expect(other.locator("html")).toHaveClass(new RegExp(scheme));
    for (const [name, viewport] of [
      ["1440", { width: 1440, height: 900 }],
      ["390", { width: 390, height: 844 }],
    ]) {
      await other.setViewportSize(viewport);
      await other.screenshot({ path: `${output}/get-started-loading-${scheme}-${name}.png` });
    }
  }
  // On a phone the example takes the place its skeleton held.
  const place = waiting.locator(".get-started-examples");
  const before = await place.boundingBox();
  release();
  await expect(waiting.getByRole("tab")).toHaveCount(defaultStarterIds.length);
  const after = await place.boundingBox();
  assert.ok(
    before && after && Math.abs(before.height - after.height) <= 24,
    `the examples keep their height: ${before?.height} then ${after?.height}`,
  );
  await other.unroute("**/api/starters");
  await other.emulateMedia({ colorScheme: "light" });
  await other.setViewportSize({ width: 1280, height: 800 });
  await owner.goto(origin + "/pages");
  const screen = owner.getByRole("region", { name: "Get started" });
  const tabs = screen.getByRole("tab");
  const preview = screen.locator(".get-started-preview");
  await expect(tabs).toHaveCount(defaultStarterIds.length);
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(owner.locator(".library-options")).toHaveCount(0);
  await expect(screen.getByText(`“${starterContent.weekly.prompt}”`)).toBeVisible();
  await expect(screen.getByText(`Reads ${starterContent.weekly.reads}`)).toBeVisible();
  // The preview is the starter's real content: its chart and its table.
  const drawnChart = (scope) =>
    scope
      .locator('section.wordgard-view-embed[data-view-id="signups_by_week"]')
      .frameLocator(".pages-chart-canvas iframe")
      .locator("svg");
  await expect(drawnChart(preview)).toContainText("Week 7", { timeout: 30000 });
  // A table loads when it nears the viewport, so scroll the preview to it.
  await preview.locator(".wordgard-dataframe-body").scrollIntoViewIfNeeded();
  await expect(preview.locator(".wordgard-dataframe-canvas")).toContainText("Week 7", {
    timeout: 30000,
  });
  await expect(preview.locator(".peer-caret > span")).toHaveText(/’s agent$|^Your agent$/);

  // The link to connect an agent, and the way back.
  await screen.getByRole("link", { name: "Connect your agent", exact: true }).click();
  await expect(owner.getByRole("heading", { name: "Connect an agent", exact: true })).toBeVisible();
  await owner.goBack();
  await expect(screen).toBeVisible();
  // A search over an empty library shows its own empty state.
  await owner.getByRole("searchbox", { name: "Search Pages" }).fill("unmatched");
  await expect(owner.getByText("No Pages match “unmatched”.")).toBeVisible();
  await expect(screen).toHaveCount(0);
  await owner.getByRole("searchbox", { name: "Search Pages" }).fill("");
  await expect(screen).toBeVisible();

  // Arrow keys move between tabs; each tab swaps the prompt and the preview.
  await tabs.first().focus();
  await owner.keyboard.press("ArrowLeft");
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await owner.keyboard.press("ArrowRight");
  await expect(tabs.first()).toBeFocused();
  // Tab leaves the tablist, reaches the preview, and goes on to the copy button.
  await owner.keyboard.press("Tab");
  await expect(preview).toBeFocused();

  const widths = [
    ["1440", { width: 1440, height: 900 }],
    ["1280", { width: 1280, height: 800 }],
    ["390", { width: 390, height: 844 }],
  ];
  for (const scheme of ["light", "dark"]) {
    await owner.emulateMedia({ colorScheme: scheme });
    await expect(owner.locator("html")).toHaveClass(new RegExp(scheme));
    for (const [name, viewport] of widths) {
      await owner.setViewportSize(viewport);
      await expect(owner.locator(".library-options")).toHaveCount(0);
      await tabs.first().click();
      await expect(drawnChart(preview)).toContainText("Week 7", { timeout: 30000 });
      // The chart redraws at its new width a moment after the resize.
      await owner.waitForTimeout(1500);
      await owner.screenshot({ path: `${output}/get-started-${scheme}-${name}.png` });
      if (name === "390") {
        // On a phone the top of the example shows before any scrolling.
        const box = await preview.boundingBox();
        assert.ok(
          box && box.y < viewport.height - 40,
          `the example starts above the fold: ${box?.y}`,
        );
        await screen
          .getByRole("button", { name: "Open a copy of this Page" })
          .scrollIntoViewIfNeeded();
        await owner.waitForTimeout(500);
        await owner.screenshot({ path: `${output}/get-started-${scheme}-${name}-sample.png` });
        await owner.evaluate(() => window.scrollTo(0, 0));
      }
    }
  }
  await owner.emulateMedia({ colorScheme: "light" });
  // At 390 nothing is wider than the screen, and controls are finger-sized.
  assert.equal(
    await owner.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    "the narrow screen doesn't scroll sideways",
  );
  for (const control of [
    tabs.first(),
    screen.getByRole("link", { name: "Connect your agent" }),
    screen.getByRole("button", { name: "Blank Page" }),
    screen.getByRole("button", { name: "Open a copy of this Page" }),
  ]) {
    const box = await control.boundingBox();
    assert.ok(box && box.height >= 44, `a 44px touch target: ${JSON.stringify(box)}`);
  }
  await owner.setViewportSize({ width: 1280, height: 800 });
  for (const id of defaultStarterIds) {
    await screen.getByRole("tab", { name: starters[id].label, exact: true }).click();
    await expect(screen.getByText(`“${starterContent[id].prompt}”`)).toBeVisible();
    await expect(preview.locator(".document-title")).toHaveText(starters[id].title);
    await owner.waitForTimeout(2500);
    await owner.screenshot({ path: `${output}/get-started-tab-${id}.png` });
  }

  // Each starter opens as a whole Page. A double click makes one.
  const made = {};
  for (const id of defaultStarterIds) {
    await owner.goto(origin + "/pages");
    const before = (await tool(owner, "list_pages", {})).body.pages.length;
    // The screen shows only while the account has no Pages of its own, so
    // every copy after the first is made through the same create_page call.
    if (id === defaultStarterIds[0]) {
      await screen.getByRole("button", { name: "Open a copy of this Page" }).dblclick();
      await owner.waitForURL(/\/p\//, { timeout: 30000 });
      made[id] = new URL(owner.url()).pathname.split("/")[2].slice(-36);
    } else {
      const created = await tool(owner, "create_page", { starter: id, nonce: crypto.randomUUID() });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      made[id] = created.body.page_id;
      await owner.goto(`${origin}/p/${made[id]}`);
    }
    await expect(owner.getByRole("textbox", { name: "Page title" })).toHaveValue(
      starters[id].title,
      {
        timeout: 30000,
      },
    );
    const after = (await tool(owner, "list_pages", {})).body.pages.length;
    assert.equal(after, before + 1, `${id}: one Page for one copy`);
    await owner.waitForTimeout(3000);
    await owner.screenshot({ path: `${output}/starter-${id}.png`, fullPage: true });
  }
  await owner.goto(`${origin}/p/${made.weekly}`);
  await expect(drawnChart(owner)).toContainText("Week 7", { timeout: 30000 });
  await owner.locator(".wordgard-dataframe-body").scrollIntoViewIfNeeded();
  await expect(owner.locator(".wordgard-dataframe-canvas")).toContainText("Week 7", {
    timeout: 30000,
  });
  // The chart leads the Page, as in the preview.
  const weekly = await tool(owner, "read_page", { page_id: made.weekly });
  assert.match(weekly.body.blocks[0].markdown, /^\\?\[View: signups_by_week/);
  assert.match(JSON.stringify(weekly.body), /Add week 8 on Monday/);
  assert.equal(
    (await tool(owner, "create_page", { starter: "trip", nonce: crypto.randomUUID() })).status,
    400,
  );

  assert.equal((await tool(other, "read_page", { page_id: made.weekly })).status, 403);
  const args = { starter: "weekly", nonce: crypto.randomUUID() };
  const copy = await tool(other, "create_page", args);
  assert.equal(copy.status, 200, JSON.stringify(copy.body));
  assert.notEqual(copy.body.page_id, made.weekly);
  assert.deepEqual((await tool(other, "create_page", args)).body, copy.body);
  await owner.goto(origin + "/pages");
  await expect(owner.getByText(starters.meeting.title, { exact: true }).first()).toBeVisible();
  await expect(screen).toHaveCount(0);

  // Reloading an account that has Pages never draws Get started, even for one
  // frame, whichever listing is slow.
  await owner.addInitScript(() => {
    globalThis.sawGetStarted = false;
    new MutationObserver(() => {
      if (document.querySelector(".get-started")) globalThis.sawGetStarted = true;
    }).observe(document, { childList: true, subtree: true });
  });
  for (const slow of ["list_pages", "list_projects"]) {
    await owner.route("**/api/tools", async (route) => {
      if (route.request().postDataJSON()?.operation === slow)
        await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    for (const address of ["/", "/pages"]) {
      const answered = owner.waitForResponse(
        (response) =>
          response.url().endsWith("/api/tools") &&
          response.request().postDataJSON()?.operation === slow,
      );
      await owner.goto(origin + address);
      await answered;
      await expect(owner.getByText(starters.meeting.title, { exact: true }).first()).toBeVisible();
      await owner.waitForTimeout(500);
      assert.equal(
        await owner.evaluate(() => globalThis.sawGetStarted),
        false,
        `${address} with a slow ${slow}`,
      );
    }
    await owner.unroute("**/api/tools");
  }

  // A deployment's own list and text, named by the ids this set replaced.
  await restartHost({
    vars: {
      PAGES_STARTERS: "design,focus,trip",
      PAGES_STARTER_FOCUS_MARKDOWN: "## My deployment focus",
    },
  });
  assert.deepEqual((await api(owner, "/api/starters")).body, [
    { id: "decision" },
    { id: "meeting", markdown: "## My deployment focus" },
    { id: "trip" },
  ]);
  // Without a session the list names the starters and keeps the text back.
  assert.deepEqual(await (await fetch(origin + "/api/starters")).json(), [
    { id: "decision" },
    { id: "meeting" },
    { id: "trip" },
  ]);
  assert.equal(
    (await tool(owner, "create_page", { starter: "weekly", nonce: crypto.randomUUID() })).status,
    400,
  );
  assert.deepEqual((await tool(other, "create_page", args)).body, copy.body);
  const custom = await tool(other, "create_page", { starter: "focus", nonce: crypto.randomUUID() });
  assert.equal(custom.status, 200, JSON.stringify(custom.body));
  const read = await tool(other, "read_page", { page_id: custom.body.page_id });
  // The deployment's text takes the starter's label, not the example's title.
  assert.equal(read.body.title, starters.meeting.label);
  assert.match(read.body.blocks[0].markdown, /My deployment focus/);
  const createdTrip = await tool(owner, "create_page", {
    starter: "trip",
    nonce: crypto.randomUUID(),
  });
  assert.equal(createdTrip.status, 200, JSON.stringify(createdTrip.body));
  await owner.goto(`${origin}/p/${createdTrip.body.page_id}`);
  await expect(owner.getByRole("textbox", { name: "Page title" })).toHaveValue(
    starters.trip.title,
    {
      timeout: 30000,
    },
  );
  const trip = await tool(owner, "read_page", { page_id: createdTrip.body.page_id });
  assert.equal(
    JSON.stringify(trip.body).match(/!\[/g)?.length,
    2,
    "the trip plan has two pictures",
  );
  // The preview shows the deployment's text, without the default prompt.
  const fresh = await signIn(browser, origin, "alice@localhost");
  await fresh.goto(origin + "/pages");
  const configured = fresh.getByRole("region", { name: "Get started" });
  await expect(configured.getByRole("tab")).toHaveCount(3);
  await configured.getByRole("tab", { name: starters.trip.label, exact: true }).click();
  await expect(configured.getByText(`“${starterContent.trip.prompt}”`)).toBeVisible();
  await expect(configured.locator(".get-started-preview .document-title")).toHaveText(
    starters.trip.title,
  );
  await configured.getByRole("tab", { name: starters.meeting.label, exact: true }).click();
  await expect(configured.locator(".get-started-preview")).toContainText("My deployment focus");
  await expect(configured.locator(".get-started-ask")).toHaveCount(0);
  await fresh.screenshot({ path: `${output}/get-started-configured.png` });
  const updated = await tool(other, "edit_page", {
    page_id: copy.body.page_id,
    revision: copy.body.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "insert_markdown", markdown: "My weekly notes" }],
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  await writeFile(output + "/report.json", JSON.stringify({ cleaned: true }));
} finally {
  await browser.close();
}
