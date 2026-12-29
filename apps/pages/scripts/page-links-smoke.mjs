// Links between Pages and to Projects in a real browser, against a running
// local Wordgard fixture: the Page and Project glyphs (once per link,
// however its text is formatted), the lock on labeled links the reader
// can't open, the hover card's faces for both kinds,
// crossing a formatted link, Escape, keyboard access from a comment link,
// Open in place for a Page and a Project's listing, the Project document's
// own links left plain, and the caret around a glyph link in an editable block. Then
// chits: bare links drawing titles or Page unavailable, their hover card and
// link menu, reveal on caret, pasting a URL (undo, paste as plain text),
// copying, and chits in comments.
//
// dev@localhost owns a target Page, a Project, and a Page that links to
// them, to a Page and a Project alice@localhost keeps private, to a heading
// on the same Page and to an external site. alice's Page and Project must
// read as unavailable to dev.
//
//   PAGES_ORIGIN=http://localhost:9894 node scripts/page-links-smoke.mjs
//
// Screenshots of each face, light and dark, desktop and phone width, land in
// PAGES_SCREENSHOTS. Each check waits on what the reader sees.
import { smokeOutput, localSmokeOrigin, launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { pageAddress, projectAddress, projectListingAddress } from "./page-address.mjs";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN || "http://localhost:9894");
const output = await smokeOutput("/tmp/pages-page-links");
const browser = await launchSmokeBrowser();
const errors = [];
const completed = [];
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const TARGET_TITLE = "Nov 5 Evening Focus";

const checkpoint = (name) => {
  completed.push(name);
  console.log("PASS " + name);
};

/** A signed-in context for `email` at the loopback issuer. */
async function signIn(email, options = {}) {
  const context = await browser.newContext({ viewport: DESKTOP, ...options });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${email}: ${error.message}`));
  const begin = await context.request.get(`${origin}/api/auth/login`, { maxRedirects: 0 });
  assert.equal(begin.status(), 302);
  const authorize = new URL(begin.headers().location);
  authorize.searchParams.set("login_hint", email);
  await page.goto(authorize.href, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".account-actions")).toBeVisible({
    timeout: 30000,
  });
  return { context, page };
}

async function tool(page, operation, args = {}) {
  const response = await page.request.fetch(`${origin}/api/tools`, {
    method: "POST",
    headers: { Origin: origin },
    data: { operation, arguments: args },
  });
  assert.ok(response.ok(), `${operation}: ${response.status()} ${await response.text()}`);
  return response.json();
}
const key = () => "page-links-" + crypto.randomUUID();
const card = (page) => page.locator(".page-link-card");
const link = (page, pageId) => page.locator(`wg-content a.page-link[data-page-id="${pageId}"]`);
const projectLink = (page, projectId) =>
  page.locator(`wg-content a.project-link[data-project-id="${projectId}"]`);
const PROJECT_TITLE = "Launch week";
const PROJECT_DESCRIPTION = "Everything for shipping link previews: plans, owners and dates.";

/** Rest the pointer on `locator` until its card shows `face`. */
async function hover(page, locator, face) {
  await page.mouse.move(2, 2);
  await expect(card(page)).toHaveCount(0, { timeout: 5000 });
  await locator.hover();
  await expect(card(page)).toHaveAttribute("data-face", face, { timeout: 15000 });
}

let stage = "sign in";
try {
  const owner = await signIn("dev@localhost");
  const alice = await signIn("alice@localhost");

  stage = "create the Pages";
  const target = await tool(owner.page, "create_page", {
    title: TARGET_TITLE,
    nonce: key(),
    markdown: [
      "Tonight's list, with an owner for each item.",
      "## Where things landed",
      "| Item | Owner |\n| --- | --- |\n| Storage spike | Kyle |\n| Chits | Quill |",
      "## Follow-ups",
      "- [ ] Decide on bare-URL chits\n- [x] Ship the hover card",
    ].join("\n\n"),
  });
  // An edit after creation: the host records when content last changed.
  const read = await tool(owner.page, "read_page", {
    page_id: target.page_id,
    include_content: false,
  });
  await tool(owner.page, "edit_page", {
    page_id: target.page_id,
    revision: read.revision,
    nonce: key(),
    operations: [{ op: "insert_markdown", markdown: "Two items need a decision before Friday." }],
  });
  const slow = await tool(owner.page, "create_page", {
    title: "Slow to load",
    nonce: key(),
    markdown: "Nothing to see.",
  });
  const secret = await tool(alice.page, "create_page", {
    title: "Alice's private notes",
    nonce: key(),
    markdown: "Not for dev.",
  });
  // dev's Project, whose content links to itself and to the target, and
  // alice's, which dev can't read.
  const project = await tool(owner.page, "create_project", {
    title: PROJECT_TITLE,
    description: PROJECT_DESCRIPTION,
    nonce: key(),
  });
  const projectRead = await tool(owner.page, "read_page", {
    project_id: project.project_id,
    include_content: false,
  });
  await tool(owner.page, "edit_page", {
    project_id: project.project_id,
    revision: projectRead.revision,
    nonce: key(),
    operations: [
      {
        op: "insert_markdown",
        after_node_id: null,
        markdown:
          "## This week\n\nShip the hover card, then chits. " +
          `See [this Project](/project/${project.project_id}) and ` +
          `[the evening focus](/p/${target.page_id}).`,
      },
    ],
  });
  const secretProject = await tool(alice.page, "create_project", {
    title: "Alice's private Project",
    nonce: key(),
  });
  const source = await tool(owner.page, "create_page", {
    title: "Links elsewhere",
    nonce: key(),
    markdown: [
      `Tonight's list is in [the evening focus](/p/${target.page_id}), and ` +
        `[Alice's notes](/p/${secret.page_id}) have the rest. ` +
        `[Another](/p/${slow.page_id}) is slow.`,
      `Jump to [the plan](#plan) or read [the nteract docs](https://nteract.io).`,
      `Plans live in [the launch Project](/project/${project.project_id}); ` +
        `[Alice's Project](/project/${secretProject.project_id}) is hers.`,
      `Formatted: [the **evening** focus](/p/${target.page_id}), ` +
        `[a <mark data-color="yellow">highlighted</mark> one](/p/${target.page_id}) and ` +
        `[some \`inline code\` too](/p/${target.page_id}).`,
      "## Plan",
      "Anything still open moves to tomorrow's list before standup.",
    ].join("\n\n"),
  });
  const sourceUrl = `${origin}/p/${source.page_id}`;
  // A comment that links to the target: its card offers only Open in new tab.
  const sourceRead = await tool(owner.page, "read_page", { page_id: source.page_id });
  const { result: comment } = await tool(owner.page, "manage_page_comment", {
    page_id: source.page_id,
    action: "add",
    node_id: sourceRead.outline.entries[0].node_id,
    body: `See [the evening focus](/p/${target.page_id}) before standup.`,
    body_format: "markdown",
    nonce: key(),
  });
  assert.ok(comment?.thread_id, "the comment's thread");
  // The routes themselves: alice's Page is the same 404 as a missing one.
  const meta = await owner.page.request.get(`${origin}/p/${target.page_id}/meta.json`);
  assert.equal(meta.status(), 200);
  assert.equal((await meta.json()).title, TARGET_TITLE);
  const refused = await owner.page.request.get(`${origin}/p/${secret.page_id}/meta.json`);
  const missing = await owner.page.request.get(`${origin}/p/${crypto.randomUUID()}/meta.json`);
  assert.equal(refused.status(), 404);
  assert.equal(await refused.text(), await missing.text());
  checkpoint("meta.json answers the owner and refuses alice's Page like a missing one");
  const projectMeta = await owner.page.request.get(
    `${origin}/project/${project.project_id}/meta.json`,
  );
  assert.equal(projectMeta.status(), 200);
  assert.deepEqual(await projectMeta.json(), {
    v: 1,
    kind: "project",
    project_id: project.project_id,
    title: PROJECT_TITLE,
    description: PROJECT_DESCRIPTION,
    role: "owner",
  });
  const projectRefused = await owner.page.request.get(
    `${origin}/project/${secretProject.project_id}/meta.json`,
  );
  const projectMissing = await owner.page.request.get(
    `${origin}/project/prj_${crypto.randomUUID()}/meta.json`,
  );
  assert.equal(projectRefused.status(), 404);
  assert.equal(await projectRefused.text(), await projectMissing.text());
  assert.equal(
    await projectRefused.text(),
    '{"error":"Project unavailable","code":"project_unavailable"}',
  );
  // The content document's card: its host writes one beside the content
  // flush that followed the edit above.
  let projectCard = null;
  for (let attempt = 0; attempt < 40 && !projectCard; attempt++) {
    const answer = await owner.page.request.get(
      `${origin}/project/${project.project_id}/card.json`,
    );
    assert.equal(answer.status(), 200);
    projectCard = (await answer.json()).card;
    if (!projectCard) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(projectCard, "the Project's content document has a stored card");
  assert.match(JSON.stringify(projectCard.blocks), /This week/);
  checkpoint("Project meta.json and card.json answer dev; alice's Project is a missing one's 404");

  stage = "glyph";
  const { page } = owner;
  await page.goto(sourceUrl);
  await expect(link(page, target.page_id).first()).toBeVisible({ timeout: 30000 });
  await expect(link(page, secret.page_id)).toBeVisible();
  // The section link and the external link draw as ordinary links.
  await expect(page.locator('wg-content a[href$="#plan"]')).not.toHaveClass(/page-link/);
  await expect(page.locator('wg-content a[href^="https://nteract.io"]')).not.toHaveClass(
    /page-link/,
  );
  const glyph = await link(page, target.page_id)
    .first()
    .evaluate((a) => {
      const after = getComputedStyle(a, "::after");
      return { content: after.content, mask: after.maskImage || after.webkitMaskImage };
    });
  // The word joiner, with empty alternative text for the accessible name.
  assert.match(glyph.content, /^"\u2060"( \/ "")?$/);
  assert.match(glyph.mask, /^url\("data:image\/svg\+xml/);
  await expect(link(page, target.page_id).first()).toHaveText("the evening focus");
  // One element, so one glyph, per link however its text is formatted.
  const formatted = page.locator("wg-content p", { hasText: "Formatted:" });
  await expect(formatted.locator("a.page-link")).toHaveText([
    "the evening focus",
    "a highlighted one",
    "some inline code too",
  ]);
  for (const [index, tag] of ["strong", "mark", "code"].entries())
    await expect(formatted.locator("a.page-link").nth(index).locator(tag)).toHaveCount(1);
  const glyphs = await formatted.evaluate(
    (p) =>
      [...p.querySelectorAll("a")].filter((a) =>
        getComputedStyle(a, "::after").maskImage?.startsWith("url("),
      ).length,
  );
  assert.equal(glyphs, 3, "three links, three glyphs");
  checkpoint("only links to other Pages draw the glyph, once per link; the link text is unchanged");
  // Project links draw the Project glyph, a different mask from the Page's.
  await expect(projectLink(page, project.project_id)).toHaveText("the launch Project");
  await expect(projectLink(page, secretProject.project_id)).toHaveText("Alice's Project");
  const projectGlyph = await projectLink(page, project.project_id).evaluate((a) => {
    const after = getComputedStyle(a, "::after");
    return { content: after.content, mask: after.maskImage || after.webkitMaskImage };
  });
  assert.match(projectGlyph.content, /^"\u2060"( \/ "")?$/);
  assert.match(projectGlyph.mask, /^url\("data:image\/svg\+xml/);
  assert.notEqual(projectGlyph.mask, glyph.mask, "the Project glyph isn't the Page glyph");
  checkpoint("Project links draw the Project glyph");

  stage = "unavailable labeled links";
  {
    // alice's Page and Project are asked for when the Page draws, with no
    // hover, and their links say so: a lock glyph, the muted colour and an
    // accessible description. The label, the link and the line stay.
    const secretLink = link(page, secret.page_id);
    const secretProjectLink = projectLink(page, secretProject.project_id);
    await expect(secretLink).toHaveAttribute("data-link-state", "unavailable");
    await expect(secretLink).toHaveAccessibleDescription("Page unavailable");
    await expect(secretProjectLink).toHaveAttribute("data-link-state", "unavailable");
    await expect(secretProjectLink).toHaveAccessibleDescription("Project unavailable");
    await expect(link(page, target.page_id).first()).toHaveAccessibleDescription("");
    // The descriptions live once each, hidden, outside every editor.
    for (const id of ["pages-link-unavailable-page", "pages-link-unavailable-project"]) {
      await expect(page.locator(`[id="${id}"]`)).toHaveCount(1);
      await expect(page.locator(`[id="${id}"]`)).toBeHidden();
      await expect(page.locator(`wg-content [id="${id}"]`)).toHaveCount(0);
    }
    await expect(secretLink).toHaveText("Alice's notes");
    await expect(secretLink).toHaveAttribute("href", new RegExp(`/p/${secret.page_id}$`));
    await expect(link(page, target.page_id).first()).not.toHaveAttribute("data-link-state");
    await expect(projectLink(page, project.project_id)).not.toHaveAttribute("data-link-state");
    const drawn = (locator) =>
      locator.evaluate((a) => {
        const after = getComputedStyle(a, "::after");
        return {
          mask: after.maskImage || after.webkitMaskImage,
          color: getComputedStyle(a).color,
          height: a.getBoundingClientRect().height,
        };
      });
    const open = await drawn(link(page, target.page_id).first());
    const locked = await drawn(secretLink);
    const lockedProject = await drawn(secretProjectLink);
    assert.notEqual(locked.mask, open.mask, "the lock replaces the Page glyph");
    assert.equal(lockedProject.mask, locked.mask, "a Project draws the same lock");
    assert.notEqual(locked.color, open.color, "an unavailable link is muted");
    assert.equal(locked.height, open.height, "the marker keeps the line's height");
  }
  checkpoint("labeled links the reader can't open are marked unavailable without a hover");

  stage = "caret and copy";
  {
    // Put the caret right after each link's last letter with the keyboard
    // and type: a Page link and an external link behave the same.
    const typedAfter = async (locator) => {
      await locator.click({ position: { x: 4, y: 4 } });
      // The editor opens its link menu on a click; close it.
      await page.keyboard.press("Escape");
      await expect(page.locator(".link-popover")).toHaveCount(0);
      const text = await locator.textContent();
      await locator.evaluate((a) => {
        const range = document.createRange();
        const walker = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
        let end;
        while (walker.nextNode()) end = walker.currentNode;
        range.setStart(end, end.length);
        range.collapse(true);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
      await page.keyboard.type("Z");
      const inside = await locator.textContent();
      await page.keyboard.press("Backspace");
      await expect(locator).toHaveText(text);
      return inside.endsWith("Z");
    };
    const pageLink = await typedAfter(link(page, target.page_id).first());
    const external = await typedAfter(page.locator('wg-content a[href^="https://nteract.io"]'));
    assert.equal(pageLink, external, "a glyph link takes typing at its end like any link");
    // Selecting the paragraph copies its text without the glyph.
    const copied = await link(page, target.page_id)
      .first()
      .evaluate((a) => {
        const range = document.createRange();
        range.selectNodeContents(a.closest("p"));
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return selection.toString();
      });
    assert.match(copied, /^Tonight's list is in the evening focus, and Alice's notes have/);
    assert.doesNotMatch(copied, /\u2060/);
    await page.mouse.click(2, 300);
    checkpoint("the caret, typing and copying around a glyph link behave as for any link");
  }

  stage = "readable card";
  await hover(page, link(page, target.page_id).first(), "readable");
  await expect(card(page).locator(".page-link-card-title")).toHaveText(TARGET_TITLE);
  await expect(card(page)).toContainText(/Edited (just now|\d+ (second|minute)s? ago)/);
  await expect(card(page).getByRole("link", { name: "Open", exact: true })).toBeVisible();
  await expect(card(page).getByRole("button", { name: "Open in new tab" })).toBeVisible();
  // The card's first screen: the stored card once the target's host wrote
  // it, or the Page icon until then.
  await expect(card(page).locator(".index-card-preview")).toBeVisible();
  const focusBefore = await page.evaluate(() => document.activeElement?.className ?? "");
  assert.doesNotMatch(focusBefore, /page-link-card/, "hovering doesn't move focus");
  // Moving from the link into the card keeps it open.
  const box = await card(page).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 10, { steps: 4 });
  await page.waitForTimeout(400);
  await expect(card(page)).toHaveAttribute("data-face", "readable");
  checkpoint("hovering a Page link shows its title, edit time, first screen and actions");

  stage = "escape";
  await page.keyboard.press("Escape");
  await expect(card(page)).toHaveCount(0);
  checkpoint("Escape closes the card");

  stage = "formatted link";
  {
    // Crossing from plain text into the bold word and on keeps one card.
    const bold = formatted.locator("a.page-link").first();
    await hover(page, bold, "readable");
    const box = await bold.boundingBox();
    const y = box.y + box.height / 2;
    for (const x of [box.x + 4, box.x + box.width * 0.45, box.x + box.width - 6]) {
      await page.mouse.move(x, y, { steps: 3 });
      await page.waitForTimeout(250);
      await expect(card(page)).toHaveAttribute("data-face", "readable");
    }
    checkpoint("the pointer crosses a formatted link without the card closing");
  }

  stage = "unavailable card";
  await hover(page, link(page, secret.page_id), "unavailable");
  await expect(card(page)).toHaveText("Page unavailable");
  await expect(card(page).locator("a, button")).toHaveCount(0);
  checkpoint("a Page the reader can't open says only that");

  stage = "Project cards";
  await hover(page, projectLink(page, project.project_id), "readable");
  await expect(card(page)).toHaveAttribute("data-kind", "project");
  await expect(card(page).locator(".page-link-card-kind")).toHaveText("Project");
  await expect(card(page).locator(".page-link-card-title")).toHaveText(PROJECT_TITLE);
  await expect(card(page).locator(".page-link-card-description")).toHaveText(PROJECT_DESCRIPTION);
  await expect(card(page).locator(".index-card-preview")).toContainText("This week");
  await expect(card(page).getByRole("link", { name: "Open", exact: true })).toHaveAttribute(
    "href",
    `${origin}/project/${project.project_id}`,
  );
  await hover(page, projectLink(page, secretProject.project_id), "unavailable");
  await expect(card(page)).toHaveText("Project unavailable");
  await expect(card(page).locator("a, button")).toHaveCount(0);
  checkpoint(
    "a Project link's card shows its title, description and content; alice's says only that",
  );

  stage = "keyboard from a comment link";
  {
    await page.mouse.move(2, 2);
    await expect(card(page)).toHaveCount(0, { timeout: 5000 });
    await page.getByRole("button", { name: /^Comments/ }).click();
    await page.locator(`.thread-row[data-thread-id="${comment.thread_id}"]`).click();
    const commentLink = page.locator(
      `#page-comments .comment-rich-content a.page-link[data-page-id="${target.page_id}"]`,
    );
    await expect(commentLink).toBeVisible();
    // Focus the element before the link, then Tab onto it: keyboard focus.
    await commentLink.evaluate((a) => {
      const all = [...document.querySelectorAll("a[href], button, [tabindex]")];
      const before = all[all.indexOf(a) - 1];
      before?.focus();
    });
    await page.keyboard.press("Tab");
    await expect(commentLink).toBeFocused();
    await expect(card(page)).toHaveAttribute("data-face", "readable", { timeout: 15000 });
    // A comment link's card offers only Open in new tab.
    await expect(card(page).locator(".page-link-card-actions > *")).toHaveText([/Open in new tab/]);
    await expect(page.locator("[data-page-link-announcer]")).toHaveText(TARGET_TITLE);
    await expect(commentLink).toHaveAttribute("aria-describedby", /page-link-card-/);
    await page.keyboard.press("Tab");
    await expect(card(page).getByRole("button", { name: "Open in new tab" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(commentLink).toBeFocused();
    await expect(card(page)).toHaveCount(1);
    // Escape closes the card only: the thread stays open.
    await page.keyboard.press("Escape");
    await expect(card(page)).toHaveCount(0);
    await expect(commentLink).toBeFocused();
    await expect(page.locator(".thread-view")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".thread-view")).toHaveCount(0);
    checkpoint(
      "Tab reaches a comment link's card and Shift-Tab returns; Escape closes only the card",
    );
    await page.goto(sourceUrl);
    await expect(link(page, target.page_id).first()).toBeVisible({ timeout: 30000 });
  }

  stage = "loading card";
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route(`**/p/${slow.page_id}/meta.json`, async (route) => {
    await held;
    await route.continue().catch(() => {});
  });
  // Links ask for their targets when the Page draws, so the held answer has
  // to be the first one this tab asks for.
  await page.goto(sourceUrl);
  await expect(link(page, slow.page_id)).toBeVisible({ timeout: 30000 });
  await expect(link(page, secret.page_id)).toHaveAttribute("data-link-state", "unavailable");
  await expect(link(page, slow.page_id)).not.toHaveAttribute("data-link-state");
  await page.mouse.move(2, 2);
  await expect(card(page)).toHaveCount(0, { timeout: 5000 });
  await link(page, slow.page_id).hover();
  await expect(card(page)).toHaveAttribute("data-face", "loading", { timeout: 15000 });
  checkpoint("a card waiting for its answer shows a skeleton");

  stage = "screenshots";
  const shots = [];
  const shoot = async (target, name) => {
    const file = `${output}/${name}.png`;
    // The card fades in; shoot it settled.
    await target.evaluate(() =>
      Promise.all(document.getAnimations().map((animation) => animation.finished)),
    );
    await target.screenshot({ path: file });
    shots.push(file);
  };
  await shoot(page, "desktop-light-loading");
  release();
  await expect(card(page)).toHaveAttribute("data-face", "readable", { timeout: 15000 });
  await page.unroute(`**/p/${slow.page_id}/meta.json`);
  for (const scheme of ["light", "dark"])
    for (const [label, viewport] of [
      ["desktop", DESKTOP],
      ["phone", PHONE],
    ]) {
      const context = await browser.newContext({
        viewport,
        colorScheme: scheme,
        storageState: await owner.context.storageState(),
      });
      const shot = await context.newPage();
      shot.on("pageerror", (error) => errors.push(`${label}-${scheme}: ${error.message}`));
      await shot.goto(sourceUrl);
      await expect(link(shot, target.page_id).first()).toBeVisible({ timeout: 30000 });
      await shoot(shot, `${label}-${scheme}-glyph`);
      await hover(shot, link(shot, target.page_id).first(), "readable");
      await expect(card(shot).locator(".page-link-card-title")).toHaveText(TARGET_TITLE);
      await shoot(shot, `${label}-${scheme}-readable`);
      // The card stays inside the viewport.
      const placed = await card(shot).boundingBox();
      assert.ok(placed.x >= 0 && placed.x + placed.width <= viewport.width, `${label} x`);
      assert.ok(placed.y >= 0 && placed.y + placed.height <= viewport.height, `${label} y`);
      await hover(shot, link(shot, secret.page_id), "unavailable");
      await shoot(shot, `${label}-${scheme}-unavailable`);
      await projectLink(shot, project.project_id).scrollIntoViewIfNeeded();
      await hover(shot, projectLink(shot, project.project_id), "readable");
      await expect(card(shot).locator(".page-link-card-description")).toHaveText(
        PROJECT_DESCRIPTION,
      );
      await expect(card(shot).locator(".index-card-preview")).toContainText("This week");
      await shoot(shot, `${label}-${scheme}-project-readable`);
      const projectPlaced = await card(shot).boundingBox();
      assert.ok(
        projectPlaced.x >= 0 && projectPlaced.x + projectPlaced.width <= viewport.width,
        `${label} project x`,
      );
      assert.ok(
        projectPlaced.y >= 0 && projectPlaced.y + projectPlaced.height <= viewport.height,
        `${label} project y`,
      );
      await hover(shot, projectLink(shot, secretProject.project_id), "unavailable");
      await shoot(shot, `${label}-${scheme}-project-unavailable`);
      await context.close();
    }
  checkpoint(`screenshots: ${shots.length} in ${output}`);

  stage = "open in place";
  await hover(page, link(page, target.page_id).first(), "readable");
  await card(page).getByRole("link", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(pageAddress(origin, target.page_id), { timeout: 15000 });
  await expect(page.locator("wg-content").first()).toContainText("Tonight's list, with an owner", {
    timeout: 30000,
  });
  await expect(card(page)).toHaveCount(0);
  checkpoint("Open goes to the Page in place");

  stage = "open a Project in place";
  await page.goto(sourceUrl);
  await expect(projectLink(page, project.project_id)).toBeVisible({ timeout: 30000 });
  await hover(page, projectLink(page, project.project_id), "readable");
  await card(page).getByRole("link", { name: "Open", exact: true }).click();
  // The Project's bare address is its listing: its name and description lead,
  // and its Edit link is the document's address.
  await expect(page).toHaveURL(projectListingAddress(origin, project.project_id), {
    timeout: 15000,
  });
  const banner = page.locator(".library-project-banner");
  await expect(banner.getByRole("heading", { level: 1 })).toContainText(PROJECT_TITLE, {
    timeout: 30000,
  });
  await expect(banner.locator(".library-project-banner-desc")).toHaveText(PROJECT_DESCRIPTION);
  await expect(banner.locator("a.library-project-edit")).toHaveAttribute(
    "href",
    `/project/${project.project_id}?doc=1`,
  );
  await page.goto(`${origin}/project/${project.project_id}?doc=1`);
  await expect(page).toHaveURL(projectAddress(origin, project.project_id), { timeout: 15000 });
  await expect(page.locator("wg-content").first()).toContainText("Ship the hover card", {
    timeout: 30000,
  });
  // In the Project's content its own link is plain; its Page link isn't.
  const self = page.locator(`wg-content a[href$="/project/${project.project_id}"]`);
  await expect(self).toHaveText("this Project");
  await expect(self).not.toHaveClass(/project-link/);
  await expect(link(page, target.page_id)).toHaveText("the evening focus");
  checkpoint(
    "Open goes to the Project's listing in place; the Project's document leaves its own link plain",
  );

  stage = "chits";
  {
    // Bare links: an agent's autolinks, to the target, alice's Page and the
    // Project, and a comment holding one.
    const targetUrl = `${origin}/p/${target.page_id}`;
    const chits = await tool(owner.page, "create_page", {
      title: "Chits",
      nonce: key(),
      markdown: [
        `See <${targetUrl}> for tonight's list; <${origin}/p/${secret.page_id}> is Alice's.`,
        `Plans: <${origin}/project/${project.project_id}>. Docs: <https://nteract.io>.`,
        "Paste here:",
        `[Labeled link to the same Page](${targetUrl})`,
        ...Array.from({ length: 24 }, (_, i) => `Scroll fixture paragraph ${i + 1}.`),
      ].join("\n\n"),
    });
    // Anchor the comment outside the paragraphs used for caret and paste checks.
    const chitsRead = await tool(owner.page, "read_page", {
      page_id: chits.page_id,
      search: ["Scroll fixture paragraph 1."],
      context_nodes: 0,
    });
    const { result: chitComment } = await tool(owner.page, "manage_page_comment", {
      page_id: chits.page_id,
      action: "add",
      node_id: chitsRead.blocks[0].nodes[0],
      body: `Start from <${targetUrl}>.`,
      body_format: "markdown",
      nonce: key(),
    });
    const chitsUrl = `${origin}/p/${chits.page_id}`;
    const chit = (page, id) =>
      page.locator(
        `.page-block wg-content a.wg-chit:is([data-page-id="${id}"], [data-project-id="${id}"])`,
      );
    const paragraph = (page, index) => page.locator("article wg-content p").nth(index);
    await owner.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const page = owner.page;
    await page.goto(chitsUrl);
    await expect(chit(page, target.page_id)).toHaveText(TARGET_TITLE, { timeout: 30000 });
    await expect(chit(page, secret.page_id)).toHaveText("Page unavailable");
    await expect(chit(page, project.project_id)).toHaveText(PROJECT_TITLE);
    for (const id of [target.page_id, secret.page_id, project.project_id]) {
      const trailing = await chit(page, id)
        .first()
        .evaluate((link) => getComputedStyle(link, "::after").content);
      assert.equal(trailing, "none", "a chit draws only its leading glyph");
    }
    // The external autolink stays a plain link showing its URL.
    await expect(paragraph(page, 1).locator('a[href="https://nteract.io/"]')).toHaveText(
      "https://nteract.io",
    );
    await expect(page.locator("wg-content .wg-chit-source").first()).toBeHidden();
    checkpoint("bare links draw as chits with each reader's title, or Page unavailable");

    await hover(page, chit(page, target.page_id), "readable");
    await expect(card(page).locator(".page-link-card-title")).toHaveText(TARGET_TITLE);
    await page.mouse.move(2, 2);
    await expect(card(page)).toHaveCount(0, { timeout: 5000 });
    const menu = page.getByRole("dialog", { name: "Link" });
    for (const anchor of [
      chit(page, target.page_id),
      page.getByText("Labeled link to the same Page", { exact: true }),
    ]) {
      await anchor.click();
      await expect(menu).toContainText(targetUrl);
      const assertAnchored = () =>
        expect(async () => {
          const linkRect = await anchor.boundingBox();
          const menuRect = await menu.boundingBox();
          assert.ok(Math.abs(menuRect.x - linkRect.x) < 2, "menu aligns with the link");
          assert.ok(
            Math.abs(menuRect.y - (linkRect.y + linkRect.height + 8)) < 4,
            "menu opens below the link",
          );
        }).toPass({ timeout: 3000 });
      await assertAnchored();
      const before = await anchor.boundingBox();
      await page.evaluate(() => window.scrollBy(0, 60));
      await expect.poll(async () => Math.round(before.y - (await anchor.boundingBox()).y)).toBe(60);
      await assertAnchored();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    checkpoint("link menus follow the visible chit and the labeled link when scrolling");

    // The caret reveals the URL as text; leaving closes the chit again.
    const first = paragraph(page, 0);
    const box = await first.boundingBox();
    await page.mouse.click(box.x + 2, box.y + box.height / 2);
    await page.keyboard.press("Home");
    for (let i = 0; i < "See ".length; i++) await page.keyboard.press("ArrowRight");
    await expect(chit(page, target.page_id)).toHaveCount(0);
    await expect(first).toContainText(targetUrl);
    await page.keyboard.press("Home");
    await expect(chit(page, target.page_id)).toHaveText(TARGET_TITLE);
    checkpoint("arrowing into a chit shows its URL as text; leaving closes it");

    // Pasting a Page URL makes a bare link, a chit once the caret moves on.
    const third = paragraph(page, 2);
    await third.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" ");
    await page.evaluate((text) => navigator.clipboard.writeText(text), targetUrl);
    await page.keyboard.press("ControlOrMeta+V");
    await expect(third.locator(`a[href="${targetUrl}"]`)).toHaveText(targetUrl);
    await page.keyboard.type(" and on");
    await expect(third.locator("a.wg-chit")).toHaveText(TARGET_TITLE);
    await expect(third).toContainText("and on");
    // Undo takes the typing back, then the link, leaving the URL as text;
    // redo puts both back.
    await page.keyboard.press("ControlOrMeta+Z");
    await page.keyboard.press("ControlOrMeta+Z");
    await expect(third.locator("a")).toHaveCount(0);
    await expect(third).toContainText(targetUrl);
    await page.keyboard.press("ControlOrMeta+Shift+Z");
    await page.keyboard.press("ControlOrMeta+Shift+Z");
    await expect(third.locator("a.wg-chit")).toHaveText(TARGET_TITLE);
    await expect(third).toContainText("and on");
    // Paste as plain text keeps plain text.
    await page.keyboard.press("End");
    await page.keyboard.type(" ");
    // Paste and Match Style (Shift held). Playwright's key table has no
    // editing command for it, so send the key with the command over CDP.
    {
      const cdp = await page.context().newCDPSession(page);
      const shift = { modifiers: 8, key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 };
      await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...shift });
      const v = { modifiers: 8 | 4 | 2, key: "V", code: "KeyV", windowsVirtualKeyCode: 86 };
      await cdp.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        ...v,
        commands: ["pasteAndMatchStyle"],
      });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...v });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...shift, modifiers: 0 });
      await cdp.detach();
    }
    await page.keyboard.type(" plain");
    // One stored link: the chit's hidden source.
    await expect(third.locator("a:not(.wg-chit)")).toHaveCount(1);
    await expect(async () => {
      const read = await tool(page, "read_page", { page_id: chits.page_id, comments: "none" });
      const markdown = read.blocks.map((block) => block.markdown).join("\n\n");
      assert.match(markdown, new RegExp(`Paste here: <${targetUrl}> and on ${targetUrl} plain`));
    }).toPass({ timeout: 15000 });
    checkpoint("a pasted URL is a bare link (<url> to agents); paste as plain text stays text");

    // Copying a chit copies the ordinary link.
    await first.click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    await page.keyboard.press("ControlOrMeta+C");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(copied.includes(targetUrl), copied);
    await page.keyboard.press("Home");
    checkpoint("copying across a chit copies its URL");

    // A comment's bare link is a chit too, and a URL pasted into a reply
    // becomes a bare link.
    await page.getByRole("button", { name: /^Comments/ }).click();
    await page.locator(`.thread-row[data-thread-id="${chitComment.thread_id}"]`).click();
    await expect(
      page.locator(
        `#page-comments .comment-rich-content a.wg-chit[data-page-id="${target.page_id}"]`,
      ),
    ).toHaveText(TARGET_TITLE, { timeout: 15000 });
    await page.getByRole("button", { name: "Reply", exact: true }).click();
    const reply = page.locator(".thread-view .comment-rich-editor wg-content").last();
    await expect(reply).toBeFocused();
    await page.evaluate((text) => navigator.clipboard.writeText(text), targetUrl);
    await page.keyboard.press("ControlOrMeta+V");
    await page.keyboard.type(" ok");
    await expect(reply.locator("a.wg-chit")).toHaveText(TARGET_TITLE);
    // A plain click on a chit in a draft doesn't follow it.
    const opened = owner.context.waitForEvent("page", { timeout: 1500 }).catch(() => null);
    await reply.locator("a.wg-chit").click();
    assert.equal(await opened, null, "a draft's chit opened a tab");
    await page.keyboard.press("Escape");
    checkpoint(
      "comments draw chits, and a URL pasted into a reply becomes one that a click doesn't follow",
    );

    for (const scheme of ["light", "dark"])
      for (const [label, viewport] of [
        ["desktop", DESKTOP],
        ["phone", PHONE],
      ]) {
        const context = await browser.newContext({
          viewport,
          colorScheme: scheme,
          storageState: await owner.context.storageState(),
        });
        const shot = await context.newPage();
        shot.on("pageerror", (error) => errors.push(`chits-${label}-${scheme}: ${error.message}`));
        await shot.goto(chitsUrl);
        await expect(chit(shot, target.page_id).first()).toHaveText(TARGET_TITLE, {
          timeout: 30000,
        });
        await shot.screenshot({ path: `${output}/${label}-${scheme}-chits.png` });
        await context.close();
      }
    checkpoint(`chit screenshots in ${output}`);
  }

  stage = "typing beside a marked link";
  {
    // The marker is attributes the viewer writes on the editor's own <a>,
    // which the editor observes. Typing around a marked link, and typing
    // while the marker arrives or clears, must behave as for any link.
    const LINE = "Before Alice's notes after.";
    const linePage = async (label, pageId) => {
      const made = await tool(owner.page, "create_page", {
        title: `Typing ${label}`,
        nonce: key(),
        markdown: `Before [Alice's notes](/p/${pageId}) after.`,
      });
      return `${origin}/p/${made.page_id}`;
    };
    const markedUrl = await linePage("marked", secret.page_id);
    const arrivingUrl = await linePage("arriving", secret.page_id);
    const clearingUrl = await linePage("clearing", target.page_id);
    const tab = async () => {
      const opened = await owner.context.newPage();
      opened.on("pageerror", (error) => errors.push(`typing: ${error.message}`));
      return opened;
    };
    const line = (on) => on.locator("wg-content p", { hasText: "after." });
    const frame = (on) =>
      on.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    /** Focus the block at its end, then move the caret to character `index`
     * of its text with the keyboard, as a reader would. */
    const placeCaret = async (on, index) => {
      const p = line(on);
      const box = await p.boundingBox();
      await p.click({ position: { x: box.width - 2, y: box.height / 2 } });
      await on.keyboard.press("Home");
      for (let step = 0; step < index; step++) await on.keyboard.press("ArrowRight");
      await frame(on);
    };
    /** The caret's character offset in the block's text. */
    const caretAt = (on) =>
      line(on).evaluate((p) => {
        const selection = getSelection();
        if (!selection.isCollapsed || !p.contains(selection.focusNode)) return null;
        const range = document.createRange();
        range.setStart(p, 0);
        range.setEnd(selection.focusNode, selection.focusOffset);
        return range.toString().length;
      });
    const lockedLink = (on) =>
      on.locator(`wg-content a.page-link[data-page-id="${secret.page_id}"]`);
    const expectLocked = async (on) => {
      await expect(lockedLink(on)).toHaveAttribute("data-link-state", "unavailable");
      await expect(lockedLink(on)).toHaveAccessibleDescription("Page unavailable");
    };

    // 1. Typing after, before and inside a link that is already marked. The
    // link mark doesn't extend at its edges, so text typed just after or
    // just before it is plain text; text typed inside the label is link text.
    {
      const on = await tab();
      await on.goto(markedUrl);
      await expectLocked(on);
      // [where, caret index, typed, the line after, the link's label after]
      const steps = [
        [
          "after",
          "Before Alice's notes".length,
          "-a1",
          "Before Alice's notes-a1 after.",
          "Alice's notes",
        ],
        ["before", "Before ".length, "b2-", "Before b2-Alice's notes-a1 after.", "Alice's notes"],
        [
          "inside",
          "Before b2-Alice's".length,
          "+c3",
          "Before b2-Alice's+c3 notes-a1 after.",
          "Alice's+c3 notes",
        ],
      ];
      for (const [where, index, typed, expected, label] of steps) {
        await placeCaret(on, index);
        assert.equal(await caretAt(on), index, `caret placed ${where} the link`);
        await on.keyboard.type(typed, { delay: 30 });
        await expect(line(on)).toHaveText(expected);
        assert.equal(await caretAt(on), index + typed.length, `caret after typing ${where}`);
        await expect(lockedLink(on)).toHaveText(label);
        await expectLocked(on);
      }
      await on.close();
    }
    checkpoint("typing after, before and inside a marked link keeps text, caret and marker");

    // 2. The marker arrives while the reader types. 4. Undo then removes
    // only typed text, and the marker's arrival is no step of its own.
    {
      const on = await tab();
      let release;
      const held = new Promise((resolve) => (release = resolve));
      await on.route(`**/p/${secret.page_id}/meta.json`, async (route) => {
        await held;
        await route.continue().catch(() => {});
      });
      await on.goto(arrivingUrl);
      await expect(lockedLink(on)).toBeVisible({ timeout: 30000 });
      await expect(lockedLink(on)).not.toHaveAttribute("data-link-state");
      await placeCaret(on, LINE.length);
      await on.keyboard.type("Typed ", { delay: 30 });
      release();
      await on.keyboard.type("while marking.", { delay: 30 });
      await expectLocked(on);
      const typed = `${LINE}Typed while marking.`;
      await expect(line(on)).toHaveText(typed);
      assert.equal(await caretAt(on), typed.length, "the caret stayed at the end of typing");
      checkpoint("the marker arriving mid-typing leaves the typed text and caret alone");

      // Each undo takes back typed text from the end; the last one leaves
      // the line as it loaded, still marked, and another undo changes nothing.
      let text = typed;
      for (let undo = 0; undo < 8 && text !== LINE; undo++) {
        await on.keyboard.press("ControlOrMeta+Z");
        await frame(on);
        const now = await line(on).textContent();
        assert.ok(
          now.length < text.length && typed.startsWith(now) && now.startsWith(LINE),
          `undo ${undo + 1} removed only typed text from the end: ${JSON.stringify(now)}`,
        );
        text = now;
      }
      assert.equal(text, LINE, "undo reached the line as loaded");
      await expectLocked(on);
      await on.keyboard.press("ControlOrMeta+Z");
      await frame(on);
      await expect(line(on)).toHaveText(LINE);
      await expectLocked(on);
      await on.keyboard.press("ControlOrMeta+Shift+Z");
      await frame(on);
      assert.ok(typed.startsWith(await line(on).textContent()), "redo restores typed text");
      await on.close();
    }
    checkpoint("undo takes back only typed text; the marker's arrival isn't a step");

    // 3. A transient unavailable answer clears on its recheck while the
    // reader types. The first meta answer is the 404 a slow host gives; the
    // recheck reaches the Page. The clock jumps past the 15 s freshness.
    {
      const on = await tab();
      await on.clock.install();
      let answered = 0;
      await on.route(`**/p/${target.page_id}/meta.json`, async (route) => {
        answered += 1;
        if (answered === 1)
          await route.fulfill({
            status: 404,
            contentType: "application/json",
            body: JSON.stringify({ error: "Page unavailable", code: "page_unavailable" }),
          });
        else await route.continue().catch(() => {});
      });
      await on.goto(clearingUrl);
      const targetLink = on.locator(`wg-content a.page-link[data-page-id="${target.page_id}"]`);
      await expect(targetLink).toHaveAttribute("data-link-state", "unavailable", {
        timeout: 30000,
      });
      await placeCaret(on, LINE.length);
      await on.keyboard.type("Typed ", { delay: 30 });
      await on.clock.fastForward(16_000);
      await on.keyboard.type("while clearing.", { delay: 30 });
      await expect(targetLink).not.toHaveAttribute("data-link-state", { timeout: 15000 });
      await expect(targetLink).toHaveAccessibleDescription("");
      assert.ok(answered >= 2, "the stale unavailable answer was asked again");
      const typed = `${LINE}Typed while clearing.`;
      await expect(line(on)).toHaveText(typed);
      assert.equal(await caretAt(on), typed.length, "the caret stayed at the end of typing");
      await on.close();
    }
    checkpoint("the marker clearing mid-typing leaves the typed text and caret alone");
  }

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ page_id: source.page_id, checks: completed }));
} catch (error) {
  console.error(`Failed at: ${stage}`);
  for (const [i, context] of browser.contexts().entries())
    for (const [j, page] of context.pages().entries())
      await page
        .screenshot({ path: `${output}/failure-${i}-${j}.png`, fullPage: false })
        .catch(() => {});
  console.error("Browser errors:", errors);
  throw error;
} finally {
  await browser.close();
}
