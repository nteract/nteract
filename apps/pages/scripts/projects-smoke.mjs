// Projects through MCP and the browser on one local OIDC deployment: create a
// Project and nested Pages over MCP, list them, open them in the browser, follow
// breadcrumbs, browse Your Pages (/?show=owned) as a list and a grid at
// desktop width, browse it and a Project's listing on a phone-sized screen,
// filter, sort and group the Pages library as an account with its own and
// shared Pages, add Pages
// from a Project at the 640px breakpoint and from the picker,
// check a direct-grant editor gets no create affordances, a Project editor
// adds Pages the owner owns while a Project viewer can't, and trash and
// restore Pages one at a time.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { pageAddress, pageIdOf, projectAddress, projectListingAddress } from "./page-address.mjs";
import {
  api as browserApi,
  createMcpClient,
  createSharer,
  createStepLogger,
  launchSmokeBrowser,
  hideRail,
  keepListView,
  smokeEnv,
} from "./smoke-harness.ts";
import { pageUrl, projectUrl } from "../shared/routes.ts";

const { origin, output, keys } = await smokeEnv({
  defaultOutput: "/tmp/pages-projects-browser",
  requireKeys: true,
  keyHint: "Run through local-sharing-e2e.mjs --projects for fixture API keys",
});
const browser = await launchSmokeBrowser();
const report = { completed: [], errors: [] };
const complete = createStepLogger("Projects E2E", report);
const mcp = createMcpClient({ origin, keys, driver: "Projects E2E agent" });
const share = createSharer(browser, origin);
const ok = async (name, operation, args) => {
  const result = await mcp(name, operation, args);
  assert.equal(result.isError, false, `${operation}: ${JSON.stringify(result.body)}`);
  return result.body;
};
// A heading's action keeps its label on one line and a 44px touch target,
// however long the title beside it. `role` is "link" for an action that is
// an address, such as Home's way to Trash.
/** The header's New menu on a dashboard screen. */
const NEW_MENU = "header details.header-new > summary";
async function oneLineButton(tab, name, label, role = "button") {
  const button = tab.getByRole(role, { name, exact: true });
  await expect(button).toBeVisible();
  const { lines, height } = await button.evaluate((element) => {
    const range = document.createRange();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let text;
    while ((text = walker.nextNode()) && !text.textContent.trim()) {}
    range.selectNodeContents(text);
    const tops = [...range.getClientRects()].map((rect) => Math.round(rect.top));
    return { lines: new Set(tops).size, height: element.getBoundingClientRect().height };
  });
  assert.equal(lines, 1, `${label}: "${name}" wraps onto ${lines} lines`);
  assert.ok(height >= 44, `${label}: "${name}" is ${height}px tall`);
}
// A glide ghost lives for a few hundred milliseconds, so count ghosts and
// caret animations as they start rather than polling for them. With `pause`
// set, each new glide and ghost is paused for a test to step.
async function watchGlide(tab) {
  await tab.evaluate(() => {
    const log = { ghosts: 0, glides: 0, pause: false, paused: [] };
    window.__glide = log;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node.classList?.contains("agent-caret-ghost")) log.ghosts++;
    }).observe(document.body, { subtree: true, childList: true });
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.matches(".peer-caret")) log.glides++;
      if (log.pause && this.matches(".peer-caret,.agent-caret-ghost")) {
        animation.pause();
        log.paused.push(animation);
      }
      return animation;
    };
  });
}
const glideLog = (tab) =>
  tab.evaluate(() => ({ ghosts: window.__glide.ghosts, glides: window.__glide.glides }));
/** The agent caret is still and sits at the end of `text`. */
function caretAtEnd(tab, text) {
  return tab.evaluate((text) => {
    const caret = [...document.querySelectorAll(".wordgard-caret-layer .peer-caret")].find(
      (element) => element.textContent.includes("Projects E2E agent"),
    );
    if (!caret || caret.getAnimations().some((animation) => animation.playState !== "finished"))
      return false;
    const walker = document.createTreeWalker(document.querySelector("wg-content"), 4);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at + text.length - 1);
      range.setEnd(node, at + text.length);
      const end = range.getBoundingClientRect();
      const box = caret.getBoundingClientRect();
      return Math.abs(box.left - end.right) <= 4 && box.top >= end.top - 6 && box.top <= end.bottom;
    }
    return false;
  }, text);
}
/** Wait until no CSS transition runs (a chevron turning, the progress bar
 * fading), with nothing focused, so a screenshot shows the settled screen. */
async function still(tab) {
  await tab.evaluate(() => document.activeElement?.blur());
  await expect
    .poll(() =>
      tab.evaluate(
        () =>
          document
            .getAnimations()
            .filter((animation) => animation instanceof CSSTransition)
            .filter((animation) => animation.playState === "running").length,
      ),
    )
    .toBe(0);
  await expect(tab.locator('.library-progress[data-active="true"]')).toHaveCount(0);
}
let owner;
// Phone-sized tabs, captured too when a step fails.
const phones = new Map();
try {
  const title = "Projects fixture " + Date.now();
  const project = await ok("owner", "manage_project", {
    action: "create",
    title,
    description: "Where the launch lives.",
    nonce: crypto.randomUUID(),
  });
  assert.match(project.project_id, /^prj_/);
  assert.equal(project.url, projectUrl(origin, { project_id: project.project_id, title }));
  assert.match(project.document_id, /^[0-9a-f-]{36}$/, "the content document's ID");
  assert.equal(project.role, "owner");
  assert.doesNotMatch(JSON.stringify(project), /home/i, "no retired field on a Project");
  const roadmap = await ok("owner", "create_page", {
    title: "Roadmap",
    markdown: "What ships when.",
    project_id: project.project_id,
    nonce: crypto.randomUUID(),
  });
  const plan = await ok("owner", "create_page", {
    title: "Q4 plan",
    markdown: "The fourth quarter.",
    parent_id: roadmap.page_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(plan.project_id, project.project_id);
  assert.equal(plan.parent_id, roadmap.page_id);
  assert.equal(roadmap.project_id, project.project_id);
  assert.equal(roadmap.parent_id, null, "a Project's top level has parent_id null");
  complete("MCP created a Project with content and a nested Page");

  // The Project's content is its own document, addressed by project_id. It
  // reads as kind "project" with a Project breadcrumb, edits through the same
  // selector, and shares its history with the document_id the catalog names.
  const content = await ok("owner", "read_page", { project_id: project.project_id });
  assert.equal(content.kind, "project");
  assert.equal(content.project_id, project.project_id);
  assert.equal(content.page_id, project.document_id);
  assert.equal(content.title, title);
  assert.equal(content.url, project.url, "content links to its Project");
  assert.deepEqual(
    content.breadcrumbs.map((crumb) => [crumb.kind, crumb.project_id, crumb.title]),
    [["project", project.project_id, title]],
  );
  assert.ok(
    content.blocks.some((block) => block.markdown.includes("Where the launch lives.")),
    "create_project's description opens the content",
  );
  const contentEdit = {
    project_id: project.project_id,
    revision: content.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "insert_markdown", markdown: "Content selector sentinel." }],
  };
  const contentReceipt = await ok("owner", "edit_page", contentEdit);
  assert.equal(contentReceipt.project_id, project.project_id);
  // An exact retry through the document_id alias replays the same receipt.
  const aliasEdit = Object.fromEntries(
    Object.entries(contentEdit).map(([key, value]) =>
      key === "project_id" ? ["page_id", project.document_id] : [key, value],
    ),
  );
  const aliasReceipt = await ok("owner", "edit_page", aliasEdit);
  assert.deepEqual(aliasReceipt.revision, contentReceipt.revision);
  const contentReadback = await ok("owner", "read_page", { project_id: project.project_id });
  assert.deepEqual(contentReadback.revision, contentReceipt.revision);
  assert.equal(
    contentReadback.blocks.filter((block) => block.markdown.includes("Content selector sentinel."))
      .length,
    1,
  );
  const bothSelectors = await mcp("owner", "read_page", {
    page_id: project.document_id,
    project_id: project.project_id,
  });
  assert.equal(bothSelectors.isError, true);
  assert.equal(bothSelectors.body.code, "invalid_arguments");
  complete(
    "Project content reads and writes through project_id, with one history behind document_id",
  );

  const projects = await ok("owner", "list_projects");
  const listedProject = projects.projects.find((entry) => entry.project_id === project.project_id);
  assert.equal(listedProject.document_id, project.document_id);
  assert.equal(listedProject.role, "owner");
  assert.equal(listedProject.url, project.url);
  assert.doesNotMatch(JSON.stringify(projects), /home/i);
  const listed = await ok("owner", "list_pages", { project_id: project.project_id });
  assert.deepEqual(
    listed.pages.map((page) => page.page_id).sort(),
    [roadmap.page_id, plan.page_id].sort(),
    "the content document is never listed as a Page",
  );
  const children = await ok("owner", "list_pages", { parent_id: roadmap.page_id });
  assert.deepEqual(
    children.pages.map((page) => page.page_id),
    [plan.page_id],
  );
  // The chain is the Project, then the parent Pages; nothing stands between.
  const read = await ok("owner", "read_page", { page_id: plan.page_id, include_content: false });
  assert.equal(read.kind, "page");
  assert.deepEqual(
    read.breadcrumbs.map((crumb) => [crumb.kind, crumb.title]),
    [
      ["project", title],
      ["page", "Roadmap"],
    ],
  );
  const topLevel = await ok("owner", "list_pages", {
    project_id: project.project_id,
    parent_id: null,
  });
  assert.deepEqual(
    topLevel.pages.map((page) => [page.page_id, page.parent_id]),
    [[roadmap.page_id, null]],
    "the Project's top level holds its immediate Pages, parent_id null",
  );
  const fetched = await ok("owner", "list_projects", { project_id: project.project_id });
  assert.equal(fetched.document_id, project.document_id);
  assert.equal(fetched.revision, 0);
  // The content document is not in the tree: it can't move or go to Trash.
  for (const [operation, args] of [
    ["delete_page", { page_id: project.document_id, nonce: crypto.randomUUID() }],
    [
      "move_page",
      {
        page_id: project.document_id,
        parent_id: roadmap.page_id,
        nonce: crypto.randomUUID(),
      },
    ],
  ]) {
    const refused = await mcp("owner", operation, args);
    assert.equal(refused.isError, true, operation);
    assert.equal(refused.body.code, "project_content_protected", operation);
  }
  complete("list_projects, list_pages by Project and parent, get_project and breadcrumbs agree");

  const mixup = await mcp("owner", "read_page", { page_id: project.project_id });
  assert.equal(mixup.isError, true);
  assert.equal(mixup.body.code, "project_id_as_page_id");
  const other = await mcp("editor", "list_projects", { project_id: project.project_id });
  assert.equal(other.isError, true);
  assert.equal(other.body.code, "project_not_found");
  const otherContent = await mcp("editor", "read_page", { project_id: project.project_id });
  assert.equal(otherContent.isError, true);
  assert.equal(
    otherContent.body.code,
    "project_not_found",
    "content answers with the Project's refusal",
  );
  complete("A Project ID passed as page_id names get_project; another account sees no Project");

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(keepListView);
  owner = await context.newPage();
  owner.on("pageerror", (error) => report.errors.push(error.message));
  const begin = await context.request.get(`${origin}/api/auth/login`, { maxRedirects: 0 });
  assert.equal(begin.status(), 302);
  const authorize = new URL(begin.headers().location);
  authorize.searchParams.set("login_hint", "dev@localhost");
  await owner.goto(authorize.href, { waitUntil: "domcontentloaded", timeout: 60000 });
  await expect(owner.locator(".account-actions")).toBeVisible({
    timeout: 60000,
  });
  // Open the Project's document: its /project/ path with ?doc=1.
  await owner.goto(`${origin}/project/${project.project_id}?doc=1`);
  await expect(owner.getByLabel("Page title")).toHaveValue(title, { timeout: 60000 });
  await expect(owner.locator("wg-content").first()).toContainText("Where the launch lives.");
  await expect(owner.locator("wg-content").first()).toHaveAttribute("contenteditable", "true");
  await expect(owner).toHaveURL(`${projectUrl(origin, project)}?doc=1`);
  const projectNav = owner.getByRole("navigation", { name: `Pages in ${title}` });
  await expect(owner.locator(".project-eyebrow")).toHaveText("Project");
  await expect(owner.locator(".project-eyebrow a")).toHaveAttribute(
    "href",
    `/project/${project.project_id}`,
  );
  // At this width the rail holds the Project's Pages, so the Pages line under
  // the title is not drawn. Hiding the rail brings the line back; the choice
  // is kept for this browser, so the steps below read the line.
  const rail = owner.locator(".page-rail");
  await expect(rail).toHaveAttribute("data-level", "tree");
  await expect(rail.getByPlaceholder("Filter 2 Pages…")).toBeVisible();
  await expect(rail.locator(".page-rail-caption")).toHaveCount(0);
  const railBar = await owner.evaluate(() => {
    const filter = document.querySelector(".page-rail-filter").getBoundingClientRect();
    const add = document.querySelector(".page-rail-add").getBoundingClientRect();
    return {
      filterTop: Math.round(filter.top),
      filterRight: Math.round(filter.right),
      addTop: Math.round(add.top),
      addLeft: Math.round(add.left),
    };
  });
  assert.ok(
    Math.abs(railBar.addTop - railBar.filterTop) <= 2 && railBar.addLeft >= railBar.filterRight,
    `+ sits inline beside filter: ${JSON.stringify(railBar)}`,
  );
  await expect(rail.locator(".page-rail-list a").first()).toBeVisible();
  await expect(projectNav).toHaveCount(0);
  // Beside the open rail, the document expands to fill the remaining width
  // rather than mirroring the rail's width as dead space on the right, and
  // re-centers once the window has room on both sides.
  const railLayout = async (width) => {
    await owner.setViewportSize({ width, height: 900 });
    await expect(rail).toBeVisible();
    return owner.evaluate(() => {
      const r = document.querySelector(".page-rail").getBoundingClientRect();
      const d = document.querySelector("main.document").getBoundingClientRect();
      const clientWidth = document.documentElement.clientWidth;
      return {
        clientWidth,
        railRight: Math.round(r.right),
        docLeft: Math.round(d.left),
        docRight: Math.round(d.right),
        docWidth: Math.round(d.width),
      };
    });
  };
  const at1120 = await railLayout(1120);
  assert.ok(at1120.docLeft >= at1120.railRight, `clears rail at 1120px: ${JSON.stringify(at1120)}`);
  assert.ok(
    at1120.clientWidth - at1120.docRight <= 2,
    `fills remaining space beside rail at 1120px: ${JSON.stringify(at1120)}`,
  );
  assert.ok(
    at1120.docWidth >= 820,
    `wide document beside rail at 1120px: ${JSON.stringify(at1120)}`,
  );
  await owner.screenshot({ path: `${output}/projects-rail-1120.png` });
  await owner.emulateMedia({ colorScheme: "dark" });
  await expect(owner.locator("html")).toHaveClass(/dark/);
  await owner.screenshot({ path: `${output}/projects-rail-1120-dark.png` });
  await owner.emulateMedia({ colorScheme: "light" });
  await expect(owner.locator("html")).not.toHaveClass(/dark/);
  const at1600 = await railLayout(1600);
  assert.equal(at1600.docWidth, 1056, `full max-width at 1600px: ${JSON.stringify(at1600)}`);
  assert.ok(
    Math.abs((at1600.clientWidth - at1600.docWidth) / 2 - at1600.docLeft) <= 2,
    `stays window-centered when both sides fit at 1600px: ${JSON.stringify(at1600)}`,
  );
  await owner.setViewportSize({ width: 1280, height: 900 });
  // Zoomed out to the Project list, the rail no longer holds the Pages: the
  // line shows beside it. The marked Project row zooms back in.
  await rail.locator(".page-rail-back").click();
  await expect(rail).toHaveAttribute("data-level", "projects");
  await expect(projectNav.getByRole("button", { name: /2 Pages/ })).toBeVisible();
  await rail.locator('.page-rail-item[aria-current="true"]').click();
  await expect(rail).toHaveAttribute("data-level", "tree");
  await expect(projectNav).toHaveCount(0);
  // A window with no room for the rail takes the rail and its button away.
  // Focus either held goes to the Go to field, not to nothing.
  const goToField = owner.locator(".app-header .document-switcher");
  for (const held of [".page-rail [data-rail-first]", ".page-rail-toggle"]) {
    await owner.locator(held).focus();
    await owner.setViewportSize({ width: 1000, height: 900 });
    await expect(owner.locator(".page-rail-toggle")).toHaveCount(0);
    await expect(goToField).toBeFocused();
    await expect(projectNav.getByRole("button", { name: /2 Pages/ })).toBeVisible();
    await owner.setViewportSize({ width: 1280, height: 900 });
    await expect(rail).toBeVisible();
  }
  // Hidden with the keyboard from inside the rail: focus goes to the button.
  await rail.locator("[data-rail-first]").focus();
  await owner.evaluate(() => document.querySelector(".page-rail-toggle").click());
  await expect(rail).toHaveCount(0);
  await expect(owner.locator(".page-rail-toggle")).toBeFocused();
  await expect(projectNav.getByRole("button", { name: /2 Pages/ })).toBeVisible();
  await projectNav.getByRole("button", { name: /2 Pages/ }).click();
  const list = projectNav.getByRole("list");
  // Project content and its tree share one editor; the content document is not a row.
  await expect(list.locator("> li")).toHaveCount(2);
  await expect(list.getByRole("link", { name: "Roadmap" })).toBeVisible();
  await expect(list.getByRole("link", { name: "Q4 plan" })).toBeVisible();
  await owner.screenshot({ path: `${output}/projects-view.png` });
  await owner.keyboard.press("Escape");
  await owner.getByRole("button", { name: "Share", exact: true }).click();
  const sharing = owner.getByRole("dialog", { name: "Share Project", exact: true });
  const inviteEmail = sharing.getByLabel("Invite by email", { exact: true });
  await expect(inviteEmail).toBeVisible();
  await expect(sharing.getByRole("button", { name: "Invite", exact: true })).toBeDisabled();
  await inviteEmail.fill("pending-project@localhost");
  await sharing.getByRole("combobox", { name: "Access", exact: true }).selectOption("editor");
  await sharing.getByRole("button", { name: "Invite", exact: true }).click();
  // Match on the state label: hovering unmasks the email and changes the text.
  const pendingRow = sharing.locator("[data-sharing-row]").filter({ hasText: "Pending" });
  await expect(pendingRow).toContainText("p•••@localhost");
  await expect(pendingRow).toContainText("Can edit");
  await expect(sharing).not.toContainText("pending-project@localhost");
  await pendingRow.hover();
  await expect(pendingRow).toContainText("pending-project@localhost");
  await owner.screenshot({ path: `${output}/project-sharing-desktop.png` });
  await owner.mouse.move(0, 0);
  await expect(pendingRow).toContainText("p•••@localhost");
  await owner.emulateMedia({ colorScheme: "dark" });
  await owner.screenshot({ path: `${output}/project-sharing-desktop-dark.png` });
  await owner.emulateMedia({ colorScheme: "light" });
  await owner.keyboard.press("Escape");
  await expect(sharing).toHaveCount(0);
  await owner.setViewportSize({ width: 390, height: 844 });
  await owner.getByRole("button", { name: "Share", exact: true }).click();
  await expect(sharing).toBeVisible();
  await owner.screenshot({ path: `${output}/project-sharing-mobile.png` });
  const sharingBounds = await sharing.boundingBox();
  assert.ok(
    sharingBounds.x >= 0 && sharingBounds.x + sharingBounds.width <= 390,
    `Project sharing panel outside mobile viewport: ${JSON.stringify(sharingBounds)}`,
  );
  await sharing
    .getByRole("button", { name: "Remove pending-project@localhost", exact: true })
    .click();
  await expect(pendingRow).toHaveCount(0);
  await owner.keyboard.press("Escape");
  await owner.setViewportSize({ width: 1280, height: 900 });
  complete("The browser opened the unified Project editor and Page tree");

  await projectNav.getByRole("button", { name: /2 Pages/ }).click();
  await list.getByRole("link", { name: "Q4 plan" }).click();
  await expect(owner.locator("wg-content").first()).toContainText("The fourth quarter.", {
    timeout: 30000,
  });
  const crumbs = owner.getByRole("navigation", { name: "Breadcrumbs" });
  await expect(crumbs).toContainText(title);
  await expect(crumbs).toContainText("Roadmap");
  await owner.screenshot({ path: `${output}/projects-breadcrumbs.png` });
  // A Page in a Project manages its direct grants; the Project note sits
  // inside the panel's gutter.
  await owner.getByRole("button", { name: "Share", exact: true }).click();
  const pageSharing = owner.getByRole("dialog", { name: "Share Page", exact: true });
  await pageSharing.getByRole("button", { name: /^Manage access/ }).click();
  const projectNote = pageSharing
    .locator(".page-sharing-note")
    .filter({ hasText: "Manage their roles in the Project" });
  await expect(projectNote).toBeVisible();
  const padding = await projectNote.evaluate((node) => {
    const style = getComputedStyle(node);
    return [parseFloat(style.paddingLeft), parseFloat(style.paddingRight)];
  });
  assert.ok(
    padding.every((value) => value >= 12),
    `Project note text runs to the Share Page edge: ${padding}`,
  );
  await owner.emulateMedia({ colorScheme: "dark" });
  await owner.screenshot({ path: `${output}/page-sharing-in-project-dark.png` });
  await owner.emulateMedia({ colorScheme: "light" });
  await owner.keyboard.press("Escape");
  await expect(pageSharing).toHaveCount(0);
  // The Project crumb leads to the Project's listing; its intro links the
  // Project's own content.
  await crumbs.getByRole("link", { name: title }).click();
  await expect(owner).toHaveURL(projectListingAddress(origin, project.project_id));
  await expect(owner.getByRole("heading", { level: 1 })).toContainText(title);
  await expect(owner.locator("a.library-project-edit")).toHaveAttribute(
    "href",
    `/project/${project.project_id}?doc=1`,
  );
  await owner.locator("a.library-project-edit").click();
  await expect(owner).toHaveURL(projectAddress(origin, project.project_id));
  await expect(owner.getByLabel("Page title")).toHaveValue(title);
  await expect(owner.locator("wg-content").first()).toContainText("Where the launch lives.");
  await owner.getByRole("button", { name: /^Go to, / }).click();
  const switcher = owner.getByRole("dialog", { name: "Go to" });
  // Over the Project's own content, Go to lists the Project's Pages, not
  // every Project.
  await expect(switcher.getByRole("group", { name: `Pages in ${title}` })).toContainText("Roadmap");
  await expect(switcher.getByRole("group", { name: "Projects", exact: true })).toHaveCount(0);
  const browse = switcher.getByRole("navigation", { name: "Browse" });
  // The footer's one way out to the lists is Home.
  await expect(browse.getByRole("link")).toHaveCount(1);
  await expect(browse.getByRole("link", { name: "Home" })).toHaveAttribute("href", "/");
  await owner.keyboard.press("Escape");
  await expect(switcher).toBeHidden();
  complete("Breadcrumbs led to the Project's listing and its content, and Go to lists its Pages");

  await owner
    .getByRole("navigation", { name: `Pages in ${title}` })
    .getByRole("button", { name: /\d+ Pages?/ })
    .click();
  await expect(owner.getByRole("button", { name: "New Page" })).toBeVisible();
  await owner.getByRole("button", { name: "New Page" }).click();
  await expect(owner.getByLabel("Page title")).toBeVisible({ timeout: 30000 });
  await expect(owner.getByRole("navigation", { name: "Breadcrumbs" })).toContainText(title);
  const after = await ok("owner", "list_pages", { project_id: project.project_id });
  assert.equal(after.pages.length, 3);
  const newPage = after.pages.find(
    (entry) => ![roadmap.page_id, plan.page_id].includes(entry.page_id),
  );
  assert.equal(newPage.parent_id, null, "New Page lands at the Project's top level");
  complete("New Page in a Project created a Page at the Project's top level");

  // The content document is not a parent: a Page can't be created under it.
  const underContent = await mcp("owner", "create_page", {
    title: "Architecture",
    markdown: "How the pieces fit.",
    parent_id: project.document_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(underContent.isError, true);
  assert.equal(underContent.body.code, "parent_unavailable");
  const topPage = await ok("owner", "create_page", {
    title: "Architecture",
    markdown: "How the pieces fit.",
    project_id: project.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(topPage.parent_id, null);
  const topPageRead = await ok("owner", "read_page", {
    page_id: topPage.page_id,
    include_content: false,
  });
  assert.deepEqual(
    topPageRead.breadcrumbs.map((crumb) => [crumb.kind, crumb.title]),
    [["project", title]],
  );
  // Open a fresh copy with sync and then the Project lookup held, so even
  // on loopback we measure the preview, the editor and the breadcrumb.
  const pagePath = `/p/${topPage.page_id}`;
  for (const { width, path, touch = false } of [
    { width: 390, path: pagePath, touch: true },
    { width: 540, path: `/project/${project.project_id}?doc=1` },
    { width: 1280, path: pagePath },
  ]) {
    const tab = await browser.newPage({
      viewport: { width, height: 844 },
      isMobile: touch,
      hasTouch: touch,
      storageState: await context.storageState(),
    });
    const sync = Promise.withResolvers();
    const placement = Promise.withResolvers();
    await tab.routeWebSocket(/\/api\/sync\?/, (socket) => {
      const server = socket.connectToServer();
      server.onMessage(async (message) => {
        await sync.promise;
        socket.send(message);
      });
    });
    await tab.route("**/api/tools", async (route) => {
      if (route.request().postDataJSON()?.operation === "read_page") await placement.promise;
      await route.continue();
    });
    const position = () =>
      tab.evaluate(() => ({
        titleTop: document.querySelector(".document-title").getBoundingClientRect().top,
        accountLeft: document.querySelector(".account-actions").getBoundingClientRect().left,
      }));
    await tab.goto(origin + path);
    await expect(tab.locator(".document-preview-title")).toBeVisible({ timeout: 15000 });
    const initial = await position();
    sync.resolve();
    await expect(tab.getByLabel("Page title")).toBeVisible({ timeout: 30000 });
    const location = tab.locator(".breadcrumbs");
    await expect(location).toHaveCount(0);
    assert.deepEqual(
      await position(),
      initial,
      `opening the editor shifted the layout at ${width}px`,
    );
    placement.resolve();
    await expect(location).toContainText(path === pagePath ? title : "Project");
    assert.deepEqual(await position(), initial, `the Project shifted the layout at ${width}px`);
    await tab.close();
  }
  complete("The title stays in place as the editor and Project arrive on phone and desktop");

  await owner.goto(`${origin}/p/${roadmap.page_id}`);
  const subPages = owner.getByRole("navigation", { name: "Sub-pages", exact: true });
  await expect(subPages).toBeVisible({ timeout: 30000 });
  // The line names the Page and the Pages in it, and lists them in place.
  await subPages.getByRole("button", { name: /^\d+ Pages? in / }).click();
  await subPages.getByRole("link", { name: "Q4 plan" }).click();
  await expect(owner).toHaveURL(pageAddress(origin, plan.page_id));
  await owner.goto(`${origin}/p/${topPage.page_id}`);
  await expect(owner.locator("wg-content").first()).toContainText("How the pieces fit.", {
    timeout: 30000,
  });
  const topPageCrumbs = owner.getByRole("navigation", { name: "Breadcrumbs" });
  await expect(topPageCrumbs.getByRole("link")).toHaveCount(1);
  await expect(topPageCrumbs.getByRole("link", { name: title })).toHaveAttribute(
    "href",
    `/project/${project.project_id}`,
  );
  const titleInset = (tab) => tab.getByLabel("Page title").evaluate((el) => el.offsetTop);
  const projectPageInset = await titleInset(owner);
  complete("A top-level Page shows the Project crumb once; the content document is no parent");

  // From a Page in the Project, the picker's New Page offers the Project and
  // Your items. "In <Project>" lands at the Project's top level and opens it.
  await owner.getByRole("button", { name: /^Go to, / }).click();
  const picker = owner.getByRole("dialog", { name: "Go to" });
  // One New Page; chosen, it asks where the Page lands.
  await picker.getByRole("button", { name: "New Page", exact: true }).click();
  const pickerCreate = picker.getByRole("group", { name: "New Page in" });
  await expect(pickerCreate.getByRole("button", { name: `New Page in ${title}` })).toBeFocused();
  await expect(
    pickerCreate.getByRole("button", { name: "New Page without a project" }),
  ).toBeVisible();
  // A long Project name truncates; "New Page in" itself never wraps.
  for (const lines of await pickerCreate.locator(".picker-create-label").evaluateAll((labels) =>
    labels.map((label) => {
      const range = document.createRange();
      range.selectNodeContents(label);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    }),
  ))
    assert.equal(lines, 1, "the picker's New Page label wraps");
  await owner.screenshot({ path: `${output}/picker-in-project.png` });
  const beforePicker = await ok("owner", "list_pages", { project_id: project.project_id });
  await pickerCreate.getByRole("button", { name: `New Page in ${title}` }).click();
  await expect(picker).toBeHidden({ timeout: 30000 });
  await expect(owner).not.toHaveURL(pageAddress(origin, topPage.page_id), { timeout: 30000 });
  await expect(owner.getByLabel("Page title")).toBeVisible({ timeout: 30000 });
  const afterPicker = await ok("owner", "list_pages", { project_id: project.project_id });
  assert.equal(afterPicker.pages.length, beforePicker.pages.length + 1);
  const pickerCreated = afterPicker.pages.find(
    (entry) => !beforePicker.pages.some((known) => known.page_id === entry.page_id),
  );
  assert.equal(pickerCreated.parent_id, null, "In <Project> is its top level");
  assert.equal(pickerCreated.project_id, project.project_id);
  await expect(owner).toHaveURL(pageAddress(origin, pickerCreated.page_id));
  complete(
    "The picker's New Page offers the Project and Your items; In <Project> lands at its top level",
  );

  // Your Pages at 1280px: Name, Source and Last activity columns, and a grid of
  // cards that this browser remembers, with no query or stored flag.
  await owner.goto(`${origin}/?show=owned`);
  await expect(owner.getByRole("heading", { level: 1, name: /^Your Pages/ })).toBeVisible({
    timeout: 60000,
  });
  const desktopPages = owner.getByRole("list", { name: "Today", exact: true });
  const desktopRow = (name) =>
    desktopPages
      .getByRole("listitem")
      .filter({ has: owner.getByRole("link", { name, exact: true }) });
  for (const name of ["Roadmap", "Q4 plan", "Architecture"])
    await expect(desktopRow(name).getByRole("link", { name: `Project ${title}` })).toBeVisible();
  // Project content is not a Page, so the library has no row for it.
  await expect(desktopRow(title)).toHaveCount(0);
  const updated = desktopRow("Q4 plan").locator("time");
  await expect(updated.locator("[aria-hidden=true]")).toHaveText(/^(now|\d+m)$/);
  await expect(updated.locator(".sr-only")).toHaveText(/^Last active .+, .+/);
  assert.ok(
    Date.parse(await updated.getAttribute("datetime")),
    "the Last activity cell names its time",
  );
  // The whole row is one target: a mouse click on the time opens the Page.
  const timeBox = await updated.boundingBox();
  await owner.mouse.click(timeBox.x + timeBox.width / 2, timeBox.y + timeBox.height / 2);
  await expect(owner).toHaveURL(pageAddress(origin, plan.page_id));
  await owner.goBack();
  await expect(owner).toHaveURL(`${origin}/?show=owned`);
  await owner.screenshot({ path: `${output}/pages-list-desktop.png` });
  const display = owner.getByRole("group", { name: "Display" });
  await expect(display.getByRole("button", { name: "Grid view" })).toBeVisible();
  await expect(display.getByRole("button", { name: "List view" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await display.getByRole("button", { name: "Grid view" }).click();
  await expect(display.getByRole("button", { name: "Grid view" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const card = desktopPages.getByRole("link", { name: "Q4 plan", exact: true });
  // A card links with the title's slug, and a click lands there.
  await expect(card).toHaveAttribute("href", `/p/${plan.page_id}/Q4-plan`);
  await expect(desktopPages.locator("a a")).toHaveCount(0);
  await owner.screenshot({ path: `${output}/pages-grid-desktop.png` });
  await owner.reload();
  await expect(display.getByRole("button", { name: "Grid view" })).toHaveAttribute(
    "aria-pressed",
    "true",
    { timeout: 60000 },
  );
  await card.click();
  await expect(owner).toHaveURL(`${origin}/p/${plan.page_id}/Q4-plan`);
  await owner.goBack();
  await expect(owner).toHaveURL(`${origin}/?show=owned`);
  await display.getByRole("button", { name: "List view" }).click();
  await desktopRow("Q4 plan")
    .getByRole("link", { name: `Project ${title}` })
    .click();
  // A row's Project label shows that Project's listing in place.
  await expect(owner).toHaveURL(projectListingAddress(origin, project.project_id));
  await expect(owner.locator(".library-project-banner h1")).toContainText(title);
  await owner.goBack();
  await expect(owner).toHaveURL(`${origin}/?show=owned`);
  await expect(desktopRow("Q4 plan")).toBeVisible();
  complete(
    "Your Pages at 1280px shows Source and Last activity columns, a remembered grid of card links, and Project labels that show their Project's listing",
  );

  // The Home link, the heading row and the menus hold still when a list comes
  // back empty. Nothing is shared with the owner, so Shared with you lists
  // nothing. The two lists are two history entries with Home between them, so
  // history.go() switches straight from one to the other. Shared with you
  // keeps its options in the heading row, so its controls row collapses to 0
  // and the body moves up to meet it in one step; every frame of each switch
  // stays on the starting or settled geometry, with no line pushed in above
  // the results while the request runs.
  {
    // What is measured, by the one-off sample and by the per-frame recorder.
    // The heading's text and its one button differ by list, so it gives its
    // box as a whole row; the rest give their own boxes.
    const install = () =>
      owner.evaluate(() => {
        window.__measure = () => {
          const box = (element) => {
            if (!element) return null;
            const rect = element.getBoundingClientRect();
            return [rect.x, rect.y, rect.width, rect.height].map(Math.round);
          };
          const body = document.querySelector(".library-body");
          const first = body
            ? [...body.children].find((child) => !child.classList.contains("sr-only"))
            : null;
          return JSON.stringify({
            back: box(document.querySelector("main a.index-back-link")),
            heading: box(document.querySelector(".library-list-heading")),
            controls: box(document.querySelector(".library-controls")),
            menus: [...document.querySelectorAll(".library-menu-button")].map(box),
            body: body ? box(body).slice(0, 3) : null,
            first: first ? Math.round(first.getBoundingClientRect().y) : null,
            clientWidth: document.documentElement.clientWidth,
          });
        };
      });
    const sample = () => owner.evaluate(() => window.__measure());
    const record = () =>
      owner.evaluate(() => {
        window.__frames = [];
        const step = () => {
          window.__frames.push(window.__measure());
          if (window.__frames.length < 90) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
    const listHeading = (name) =>
      owner.getByRole("heading", { level: 1, name: new RegExp(`^${name}`) });
    // The dashboard's links reach each list; Shared with you is at /?show=shared.
    await owner.locator("main a.index-back-link").click();
    await expect(owner).toHaveURL(`${origin}/`);
    const lists = owner.getByRole("navigation", { name: "Lists" });
    await expect(lists.getByRole("link", { name: "Home", exact: true })).toHaveAttribute(
      "href",
      "/",
    );
    await expect(lists.getByRole("link", { name: "Trash", exact: true })).toHaveAttribute(
      "href",
      "/trash",
    );
    await lists.getByRole("link", { name: "Shared with you", exact: true }).click();
    await expect(owner).toHaveURL(`${origin}/?show=shared`);
    await expect(listHeading("Shared with you")).toBeVisible({ timeout: 30000 });
    await expect(owner.locator(".library-empty")).toHaveText("Nothing is shared with you yet.", {
      timeout: 30000,
    });
    // Shared with you has no New Page of its own and no Group by switch.
    await expect(owner.getByRole("button", { name: "New Page", exact: true })).toHaveCount(0);
    await expect(owner.getByRole("group", { name: "Group by" })).toHaveCount(0);
    await install();
    const shared = await sample();
    await owner.evaluate(() => history.go(-2));
    await expect(owner).toHaveURL(`${origin}/?show=owned`);
    await expect(listHeading("Your Pages")).toBeVisible({ timeout: 30000 });
    await expect(desktopRow("Q4 plan")).toBeVisible({ timeout: 30000 });
    await expect(owner.locator(".library-results")).toHaveAttribute("aria-busy", "false");
    assert.equal(
      await owner.evaluate(() => getComputedStyle(document.documentElement).scrollbarGutter),
      "stable",
      "the library keeps its scrollbar's room",
    );
    await install();
    const before = await sample();
    const chrome = (raw) => {
      const { back, heading, menus, clientWidth } = JSON.parse(raw);
      return { back, heading, menus, clientWidth };
    };
    assert.deepEqual(
      chrome(shared),
      chrome(before),
      "Shared with you keeps the same Home link, heading row, menus and width as Your Pages",
    );
    assert.equal(
      JSON.parse(shared).controls[3],
      0,
      "Shared with you collapses the empty controls row",
    );
    // Every recorded frame stays on `from` until the switch lands on `to`,
    // with no wobble frame in between and no bounce back.
    const unexpected = (frames, from, to) => {
      let switched = false;
      const bad = [];
      for (const frame of frames) {
        if (frame === to) switched = true;
        else if (switched || frame !== from) bad.push(frame);
      }
      return [...new Set(bad)];
    };
    await record();
    await owner.evaluate(() => history.go(2));
    await expect(owner).toHaveURL(`${origin}/?show=shared`);
    await expect(owner.locator(".library-empty")).toHaveText("Nothing is shared with you yet.", {
      timeout: 30000,
    });
    await expect.poll(() => owner.evaluate(() => window.__frames.length)).toBe(90);
    const frames = await owner.evaluate(() => window.__frames);
    assert.deepEqual(
      unexpected(frames, before, shared),
      [],
      `the library wobbled switching to an empty list: ${before} -> ${shared}`,
    );
    assert.equal(await sample(), shared);
    await still(owner);
    await owner.screenshot({ path: `${output}/library-empty-shared.png` });
    await record();
    await owner.evaluate(() => history.go(-2));
    await expect(owner).toHaveURL(`${origin}/?show=owned`);
    await expect(desktopRow("Q4 plan")).toBeVisible({ timeout: 30000 });
    await expect.poll(() => owner.evaluate(() => window.__frames.length)).toBe(90);
    assert.deepEqual(
      unexpected(await owner.evaluate(() => window.__frames), shared, before),
      [],
      `the library wobbled switching back from an empty list: ${shared} -> ${before}`,
    );
    assert.equal(await sample(), before);
  }
  complete("Switching to an empty list and back moves no control, and the results stay put");

  // On a phone Your Pages lists from the shell, and starts the editor once
  // the session names an account.
  const phoneContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    storageState: await context.storageState(),
  });
  // The phone reads list rows and their times. Its storage is a copy of the
  // owner's, so pin the list here rather than rely on the owner's last toggle.
  await phoneContext.addInitScript(() => localStorage.setItem("nteract.pages.view", "list"));
  const phone = await phoneContext.newPage();
  phones.set("phone", phone);
  phone.on("pageerror", (error) => report.errors.push(error.message));
  const chunks = [];
  phone.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/^\/chunks\/[A-Z2-7]{8}\.js$/.test(pathname)) chunks.push(pathname);
  });
  // An agent edits the Page the phone opened from an index route; its caret
  // must show, with the editor the list warmed.
  const agentEdits = async (tab, pageId, matchText, replacement) => {
    const read = await ok("owner", "read_page", { page_id: pageId });
    const block = read.blocks.find((entry) => entry.markdown.includes(matchText));
    assert.ok(block, `read_page finds "${matchText}"`);
    await ok("owner", "edit_page", {
      page_id: pageId,
      revision: read.revision,
      nonce: crypto.randomUUID(),
      operations: [
        {
          op: "replace_match",
          node_id: read.outline.entries[0].node_id,
          match_text: matchText,
          replacement,
        },
      ],
    });
    await expect(tab.locator("wg-content").first()).toContainText(replacement, {
      timeout: 30000,
    });
    await expect(
      tab.locator(".wordgard-caret-layer .peer-caret", { hasText: "Projects E2E agent" }),
    ).toBeVisible({ timeout: 30000 });
  };
  const fitsScreen = async (label) => {
    const width = await phone.evaluate(() => [
      document.documentElement.scrollWidth,
      window.innerWidth,
    ]);
    assert.ok(width[0] <= width[1], `${label} scrolls sideways: ${width}`);
  };
  const minimumRowHeight = async (list) => {
    const heights = await list
      .locator(":scope > li")
      .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
    assert.ok(heights.length > 0);
    assert.ok(Math.min(...heights) >= 44, `row heights ${heights}`);
  };

  await phone.goto(`${origin}/?show=owned`);
  // Only live links count. A template in the head also carries inert
  // preloads that belong to the first executable view.
  const shellChunks = await phone
    .locator('head link[rel="modulepreload"]')
    .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  const nonShellChunks = () => chunks.filter((chunk) => !shellChunks.includes(chunk));
  const allPages = phone.getByRole("list", { name: "Today", exact: true });
  await expect(phone.getByRole("heading", { level: 1, name: /^Your Pages/ })).toBeVisible({
    timeout: 60000,
  });
  const pageRow = (name) =>
    allPages.getByRole("listitem").filter({ has: phone.getByRole("link", { name, exact: true }) });
  // A phone keeps Name and Last activity; the Source column is desktop-only.
  for (const name of ["Roadmap", "Q4 plan", "Architecture"]) {
    await expect(pageRow(name).locator("time")).toBeVisible();
    await expect(pageRow(name).locator(".index-cell-source")).toBeHidden();
  }
  await expect(pageRow(title)).toHaveCount(0);
  await fitsScreen("Your Pages");
  await minimumRowHeight(allPages);
  // Identify the editor from the modules the list requested: the list
  // (LibraryList.tsx) is a lazy module too, so a non-shell URL alone is
  // ambiguous.
  const findEditor = async () => {
    for (const chunk of new Set(nonShellChunks())) {
      const source = await (await phoneContext.request.get(origin + chunk)).text();
      if (/export\s*\{[^}]*\bPageSession\b/.test(source)) return chunk;
    }
    return null;
  };
  let editorChunk = null;
  await expect
    .poll(async () => (editorChunk = await findEditor()), { timeout: 30000 })
    .not.toBeNull();
  await phone.screenshot({ path: `${output}/pages-mobile.png` });
  complete("Your Pages on a phone lists Pages by Name and Last activity, and warms the editor");

  await phone.getByRole("searchbox", { name: "Search Pages" }).fill("Q4");
  await expect(phone).toHaveURL(`${origin}/?q=Q4&show=owned`);
  await expect(allPages.getByRole("listitem")).toHaveCount(1);
  await expect(pageRow("Q4 plan")).toBeVisible();
  await phone.screenshot({ path: `${output}/pages-search-mobile.png` });
  // The whole row opens the Page: tap its far edge, away from the title.
  const row = pageRow("Q4 plan");
  const box = await row.boundingBox();
  await row.tap({ position: { x: box.width - 12, y: box.height - 8 } });
  await expect(phone).toHaveURL(pageAddress(origin, plan.page_id));
  await expect(phone.locator("wg-content").first()).toContainText("The fourth quarter.", {
    timeout: 30000,
  });
  await agentEdits(phone, plan.page_id, "The fourth quarter.", "The fourth quarter, revised.");
  await phone.screenshot({ path: `${output}/agent-caret-from-pages-mobile.png` });
  await phone.goBack();
  await expect(phone).toHaveURL(`${origin}/?q=Q4&show=owned`);
  await expect(phone.getByRole("searchbox", { name: "Search Pages" })).toHaveValue("Q4");
  await expect(pageRow("Q4 plan")).toBeVisible();
  complete(
    "Search narrowed Your Pages, a row opened its Page with an agent's caret, and Back returned to the search",
  );

  // Home lists the Project as a row, which leads to the Project's listing:
  // its description, and the link to its content.
  await phone.goto(`${origin}/`);
  const projectRow = phone
    .locator("main.library-home")
    .getByRole("link", { name: title, exact: true });
  await projectRow.tap();
  await expect(phone).toHaveURL(projectListingAddress(origin, project.project_id));
  await expect(phone.locator(".library-project-banner-desc")).toHaveText("Where the launch lives.");
  await fitsScreen("the Project's listing");
  await phone.locator("a.library-project-edit").tap();
  await expect(phone).toHaveURL(projectAddress(origin, project.project_id));
  const mobileProjectNav = phone.getByRole("navigation", { name: `Pages in ${title}` });
  await expect(mobileProjectNav).toBeVisible();
  await expect(phone.locator("wg-content").first()).toContainText("Where the launch lives.");
  await fitsScreen("the Project");
  await mobileProjectNav.getByRole("button", { name: /\d+ Pages?/ }).tap();
  await oneLineButton(phone, "New Page", "the Project");
  await phone.screenshot({ path: `${output}/project-mobile.png` });
  await phone.goBack();
  await expect(phone).toHaveURL(projectListingAddress(origin, project.project_id));
  await phone.goBack();
  await expect(phone).toHaveURL(`${origin}/`);
  await expect(projectRow).toBeVisible();
  complete(
    "Home's Project row opens its listing with its description, which opens the Project with New Page on one line, and Back returns",
  );

  // The Project at the 640px breakpoint: the Project eyebrow instead of a crumb
  // repeating the title, the Project's Pages under the title, and an inline
  // New Page action in the popover that adds one at the top level and opens it.
  await phone.setViewportSize({ width: 640, height: 900 });
  await phone.goto(`${origin}/project/${project.project_id}?doc=1`);
  const chip = phone.locator(".project-eyebrow");
  await expect(chip).toHaveText("Project", { timeout: 60000 });
  await expect(phone.getByRole("navigation", { name: "Breadcrumbs" })).toHaveCount(0);
  const projectPages = phone.getByRole("navigation", { name: `Pages in ${title}` });
  const pagesTrigger = projectPages.getByRole("button", { name: /\d+ Pages?/ });
  const triggerHeight = (await pagesTrigger.boundingBox()).height;
  assert.ok(triggerHeight >= 44, `the Project Pages trigger is ${triggerHeight}px tall at 640px`);
  await pagesTrigger.tap();
  await expect(projectPages.getByRole("link", { name: "Roadmap" })).toBeVisible();
  await fitsScreen("the Project at 640px");
  await minimumRowHeight(projectPages.getByRole("list"));
  await phone.screenshot({ path: `${output}/project-editor-640.png` });
  const beforeRowCreate = await ok("owner", "list_pages", { project_id: project.project_id });
  // A double tap: both clicks land before React disables the row. The
  // one-at-a-time guard drops the second; the unit tests pin the guard
  // itself (page-create-machine.test.mjs).
  await projectPages.getByRole("button", { name: "New Page" }).evaluate((button) => {
    button.click();
    button.click();
  });
  await expect(phone).not.toHaveURL(new RegExp(`/project/${project.project_id}([/?]|$)`), {
    timeout: 30000,
  });
  await expect(phone.getByLabel("Page title")).toBeVisible({ timeout: 30000 });
  // A new Page names itself first: the title has focus, not the body.
  await expect(phone.getByLabel("Page title")).toBeFocused();
  const projectPageCount = async () =>
    (await ok("owner", "list_pages", { project_id: project.project_id })).pages.length;
  await expect.poll(projectPageCount, { timeout: 30000 }).toBe(beforeRowCreate.pages.length + 1);
  await phone.waitForTimeout(1000);
  assert.equal(
    await projectPageCount(),
    beforeRowCreate.pages.length + 1,
    "a double tap made one Page",
  );
  const afterRowCreate = await ok("owner", "list_pages", { project_id: project.project_id });
  const rowCreated = afterRowCreate.pages.find(
    (entry) => !beforeRowCreate.pages.some((known) => known.page_id === entry.page_id),
  );
  assert.equal(rowCreated.parent_id, null, "New Page lands at the top level");
  assert.equal(rowCreated.project_id, project.project_id);
  await expect(phone).toHaveURL(pageAddress(origin, rowCreated.page_id));
  // The phone header (⋯) starts below 601px, so at 640px the page menu is
  // Document actions. New sub-page there creates under the open Page.
  await phone.locator('summary[aria-label="Document actions"]').tap();
  await phone
    .locator(".document-actions .menu-popover")
    .getByRole("button", { name: "New sub-page" })
    .tap();
  await expect
    .poll(async () => (await ok("owner", "list_pages", { parent_id: rowCreated.page_id })).pages, {
      timeout: 30000,
    })
    .toHaveLength(1);
  const [sub] = (await ok("owner", "list_pages", { parent_id: rowCreated.page_id })).pages;
  await expect(phone).toHaveURL(pageAddress(origin, sub.page_id), { timeout: 30000 });
  await expect(phone.getByLabel("Page title")).toBeVisible({ timeout: 30000 });
  await expect(phone.getByRole("navigation", { name: "Sub-pages", exact: true })).toHaveCount(0);
  await phone.getByRole("button", { name: /^Go to, / }).tap();
  await expect(phone.getByRole("dialog", { name: "Go to" })).not.toContainText("Sub-pages");
  // Wider than the phone sheet, so Go to opens in place and has no close button.
  await phone.keyboard.press("Escape");
  await expect(phone.getByRole("dialog", { name: "Go to" })).toBeHidden();
  await fitsScreen("a new sub-page at 640px");
  complete(
    "At 640px the Project shows its chip, Pages and New Page; Document actions adds a sub-page",
  );

  // On a phone the same entry is in the ⋯ menu, on Pages but not on the
  // Project, which has its New Page row instead.
  await phone.setViewportSize({ width: 390, height: 844 });
  const phoneMenu = phone.getByRole("button", { name: "More page actions" });
  await phoneMenu.tap();
  await expect(phone.getByRole("menuitem", { name: "New sub-page" })).toBeVisible();
  await phone.screenshot({ path: `${output}/new-sub-page-menu-phone.png` });
  await phone.keyboard.press("Escape");
  await phone.goto(`${origin}/project/${project.project_id}?doc=1`);
  await expect(chip).toBeVisible({ timeout: 60000 });
  await fitsScreen("the Project on a phone");
  await phoneMenu.tap();
  await expect(phone.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
  await expect(phone.getByRole("menuitem", { name: "New sub-page" })).toHaveCount(0);
  await phone.keyboard.press("Escape");
  complete("On a phone ⋯ offers New sub-page on a Project's Page, not on the Project itself");

  // Owner-only: alice holds direct grants on the content document (by its
  // document_id, as grants on existing content documents do) and on Roadmap,
  // but doesn't own the Project. She sees no chip, no Project Pages, no New
  // sub-page and a plain New Page, and the API refuses her creates in the
  // Project. Direct access never reveals the Project.
  for (const pageId of [project.document_id, roadmap.page_id]) {
    const current = await browserApi(owner, `/api/access?page=${pageId}`);
    assert.equal(current.status, 200);
    const invited = await browserApi(owner, `/api/access?page=${pageId}`, {
      action: "invite",
      email: "alice@localhost",
      role: "editor",
      expected_revision: current.body.access.revision,
      nonce: crypto.randomUUID(),
    });
    assert.equal(invited.status, 200, JSON.stringify(invited.body));
  }
  const aliceContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await aliceContext.addInitScript(hideRail);
  await aliceContext.addInitScript(keepListView);
  const alice = await aliceContext.newPage();
  phones.set("alice", alice);
  alice.on("pageerror", (error) => report.errors.push(error.message));
  const aliceLogin = await aliceContext.request.get(`${origin}/api/auth/login`, {
    maxRedirects: 0,
  });
  const aliceAuthorize = new URL(aliceLogin.headers().location);
  aliceAuthorize.searchParams.set("login_hint", "alice@localhost");
  await alice.goto(aliceAuthorize.href, { waitUntil: "domcontentloaded", timeout: 60000 });
  await expect(alice.locator(".account-actions")).toBeVisible({
    timeout: 60000,
  });
  const documentActions = (tab) =>
    tab.locator(".document-actions .menu-popover").getByRole("button");
  await alice.goto(`${origin}/p/${project.document_id}`);
  await expect(alice.locator("wg-content").first()).toContainText("Where the launch lives.", {
    timeout: 30000,
  });
  await expect(alice.locator("wg-content").first()).toHaveAttribute("contenteditable", "true");
  await expect(alice).toHaveURL(pageAddress(origin, project.document_id), {
    timeout: 30000,
  });
  await expect(alice.getByRole("navigation", { name: "Project", exact: true })).toHaveCount(0);
  await expect(alice.getByRole("navigation", { name: `Pages in ${title}` })).toHaveCount(0);
  // "editor" is alice's fixture API key.
  const aliceContent = await ok("editor", "read_page", {
    page_id: project.document_id,
    include_content: false,
  });
  assert.equal(aliceContent.kind, "page", "a direct grantee sees a Page, not the Project");
  assert.equal(aliceContent.project_id, undefined);
  const aliceByProject = await mcp("editor", "read_page", { project_id: project.project_id });
  assert.equal(aliceByProject.isError, true);
  assert.equal(aliceByProject.body.code, "project_not_found");
  await alice.goto(`${origin}/p/${roadmap.page_id}`);
  await expect(alice.locator("wg-content").first()).toContainText("What ships when", {
    timeout: 30000,
  });
  await expect(alice.locator("wg-content").first()).toHaveAttribute("contenteditable", "true");
  await alice.locator('summary[aria-label="Document actions"]').click();
  await expect(documentActions(alice).filter({ hasText: "Copy link" })).toBeVisible();
  await expect(documentActions(alice).filter({ hasText: "New sub-page" })).toHaveCount(0);
  await alice.locator('summary[aria-label="Document actions"]').click();
  await alice.getByRole("button", { name: /^Go to, / }).click();
  const alicePicker = alice.getByRole("dialog", { name: "Go to" });
  await expect(alicePicker.getByRole("button", { name: "New Page", exact: true })).toBeVisible();
  await expect(alicePicker.getByRole("group", { name: "New Page" })).toHaveCount(0);
  await alice.screenshot({ path: `${output}/shared-editor-no-create.png` });
  await alice.keyboard.press("Escape");
  await expect(alicePicker).toBeHidden();
  // The Pages library as alice, who owns Pages in and out of a Project and has
  // two of the owner's Pages shared with her: tabs, the Project filter, sort,
  // groups, the address through reload and Back, and the list on a phone.
  const aliceProject = await ok("editor", "manage_project", {
    action: "create",
    title: "Field notes " + Date.now(),
    nonce: crypto.randomUUID(),
  });
  const alpha = await ok("editor", "create_page", {
    title: "Alpha survey",
    markdown: "Sites to visit.",
    project_id: aliceProject.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(alpha.project_id, aliceProject.project_id);
  const zeta = await ok("editor", "create_page", {
    title: "Zeta loose note",
    markdown: "Outside any Project.",
    nonce: crypto.randomUUID(),
  });
  // An edit after the catalog entry was written, so Zeta's content time
  // moves past its updated_at once the host reports it (at most one content
  // activity window, 60 s, later; checked below).
  {
    const read = await ok("editor", "read_page", { page_id: zeta.page_id });
    const block = read.blocks.find((entry) => entry.markdown.includes("Outside any Project."));
    assert.ok(block, "read_page finds Zeta's paragraph");
    await ok("editor", "edit_page", {
      page_id: zeta.page_id,
      revision: read.revision,
      nonce: crypto.randomUUID(),
      operations: [
        {
          op: "replace_match",
          node_id: read.outline.entries[0].node_id,
          match_text: "Outside any Project.",
          replacement: "Outside any Project. Revisited.",
        },
      ],
    });
  }
  const shots = output;
  const library = alice.locator(".library-results");
  const rowLink = (name) => library.getByRole("link", { name, exact: true });
  // Every list's head: its name in the h1, with its count beside it.
  const listHeading = (name) =>
    alice.getByRole("heading", { level: 1, name: new RegExp(`^${name}`) });
  const homeLink = alice.locator("main a.index-back-link");
  const aliceNewPage = alice.locator(NEW_MENU);
  // Sort is two segments; the chosen one is pressed.
  const sortSegment = (view, choice) =>
    view.getByRole("group", { name: "Sort" }).getByRole("button", { name: choice, exact: true });
  const sortBy = async (choice) => {
    await sortSegment(alice, choice).click();
    await expect(sortSegment(alice, choice)).toHaveAttribute("aria-pressed", "true");
  };
  // Your Pages, the list of alice's own Pages with the grouping controls, is
  // at /?show=owned; / is Home. `rest` is the rest of its search.
  const at = (rest = "") => `${origin}/?show=owned${rest}`;
  // What each library visit costs: list_pages and list_projects calls at
  // /api/tools, counted from a mark once the screen has settled: the rows
  // are no longer busy and no tool call is in flight.
  const toolCalls = [];
  const toolsInFlight = new Set();
  const isToolCall = (request) =>
    request.method() === "POST" && new URL(request.url()).pathname === "/api/tools";
  alice.on("request", (request) => {
    if (!isToolCall(request)) return;
    toolsInFlight.add(request);
    try {
      toolCalls.push(JSON.parse(request.postData() ?? "{}").operation);
    } catch {}
  });
  for (const settled of ["requestfinished", "requestfailed"])
    alice.on(settled, (request) => toolsInFlight.delete(request));
  const listingsSince = async (mark) => {
    await expect(library).toHaveAttribute("aria-busy", "false", { timeout: 30000 });
    await expect.poll(() => toolsInFlight.size, { timeout: 30000 }).toBe(0);
    const made = toolCalls.slice(mark);
    return {
      list_pages: made.filter((name) => name === "list_pages").length,
      list_projects: made.filter((name) => name === "list_projects").length,
    };
  };
  const coldMark = toolCalls.length;
  await alice.goto(at());
  await expect(alice.getByRole("heading", { level: 1, name: /^Your Pages/ })).toBeAttached({
    timeout: 60000,
  });
  // Her own Pages, in a Project or not. The owner's Pages shared with her
  // are under Shared with you.
  for (const name of ["Alpha survey", "Zeta loose note"])
    await expect(rowLink(name)).toBeVisible({ timeout: 30000 });
  for (const name of ["Roadmap", title]) await expect(rowLink(name)).toHaveCount(0);
  await expect(listHeading("Your Pages")).toBeVisible();
  await expect(listHeading("Your Pages").locator(".library-list-note")).toHaveText(/^\d+ Pages$/);
  await expect(homeLink).toHaveAttribute("href", "/");
  await expect(aliceNewPage).toBeVisible();
  assert.deepEqual(
    await listingsSince(coldMark),
    { list_pages: 1, list_projects: 1 },
    "a cold visit to Your Pages lists once and asks list_projects once",
  );
  complete("A cold library visit sends one list_pages and one list_projects");
  // Last activity is the time list_pages orders by: content_updated_at, else
  // updated_at. Zeta's edit above moves its content time past its catalog
  // time once the host reports it; the row then shows the content time.
  const aliceSession = await browserApi(alice, "/api/auth/session");
  assert.equal(aliceSession.status, 200, JSON.stringify(aliceSession.body));
  const listedZeta = async () => {
    const listed = await browserApi(alice, "/api/tools", {
      operation: "list_pages",
      arguments: { limit: 50, query: "Zeta loose note" },
    });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(
      listed.body.principal,
      aliceSession.body.identity.principal,
      "list_pages names the account that answered",
    );
    return listed.body.pages.find((page) => page.page_id === zeta.page_id) ?? null;
  };
  await expect
    .poll(
      async () => {
        const page = await listedZeta();
        return (
          !!page?.content_updated_at &&
          Date.parse(page.content_updated_at) > Date.parse(page.updated_at)
        );
      },
      { timeout: 90000, intervals: [1000, 2000, 5000] },
    )
    .toBe(true);
  const zetaListed = await listedZeta();
  await alice.reload();
  await expect(rowLink("Zeta loose note")).toBeVisible({ timeout: 30000 });
  await expect(
    library
      .getByRole("listitem")
      .filter({ has: alice.getByRole("link", { name: "Zeta loose note", exact: true }) })
      .locator(".index-cell-updated time"),
  ).toHaveAttribute("datetime", new Date(zetaListed.content_updated_at).toISOString());
  complete("A row whose content and catalog times differ shows its last activity");

  // Home links to each list; Shared with you is at /?show=shared.
  await homeLink.click();
  await expect(alice).toHaveURL(`${origin}/`);
  await alice
    .getByRole("navigation", { name: "Lists" })
    .getByRole("link", { name: "Shared with you", exact: true })
    .click();
  await expect(alice).toHaveURL(`${origin}/?show=shared`);
  await expect(listHeading("Shared with you")).toBeVisible({ timeout: 30000 });
  await expect(rowLink("Roadmap")).toBeVisible();
  await expect(rowLink("Zeta loose note")).toHaveCount(0);
  await expect(
    library
      .getByRole("listitem")
      .filter({ has: alice.getByRole("link", { name: "Roadmap", exact: true }) })
      .locator(".index-row-shared"),
  ).toHaveText("Can edit");
  const groupControl = (label) =>
    alice
      .getByRole("group", { name: "Group by" })
      .getByRole("button", { name: label, exact: true });
  // Shared with you names no Project to filter by, shows by person with no
  // Group by switch, and makes no Page.
  await expect(listHeading("Shared with you").locator(".library-list-note")).toHaveText(
    /^\d+ Pages? · \d+ (person|people)$/,
  );
  await expect(alice.locator(".library-project-banner")).toHaveCount(0);
  await expect(alice.getByRole("group", { name: "Group by" })).toHaveCount(0);
  await expect(aliceNewPage).toBeVisible();
  await alice.goBack();
  await expect(alice).toHaveURL(`${origin}/`);
  await alice.goForward();
  await expect(alice).toHaveURL(`${origin}/?show=shared`);
  await expect(listHeading("Shared with you")).toBeVisible({ timeout: 30000 });
  // Your Pages has no link in the header; its address opens it.
  await alice.goto(at());
  await expect(alice).toHaveURL(at());
  await expect(listHeading("Your Pages")).toBeVisible();
  await expect(rowLink("Zeta loose note")).toBeVisible();
  await expect(rowLink("Roadmap")).toHaveCount(0);
  complete("The library lists the account's own Pages and the Pages shared with it");

  // A Project's listing: its Pages under a plain head that names it. A
  // `project` in the library's search settles on the listing's own address.
  const projectBanner = alice.locator(".library-project-banner");
  const aliceListing = projectListingAddress(origin, aliceProject.project_id);
  await alice.goto(at(`&project=${aliceProject.project_id}`));
  await expect(alice).toHaveURL(aliceListing);
  await expect(listHeading(aliceProject.title)).toBeVisible({ timeout: 60000 });
  await expect(projectBanner.locator("h1 svg.library-project-banner-icon")).toBeVisible();
  await expect(projectBanner.locator("button.library-project-about")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(aliceNewPage).toHaveCount(1);
  await expect(rowLink("Alpha survey")).toBeVisible();
  await expect(rowLink("Zeta loose note")).toHaveCount(0);
  await alice.goto(at());
  await expect(listHeading("Your Pages")).toBeVisible();
  await expect(projectBanner).toHaveCount(0);
  await expect(rowLink("Zeta loose note")).toBeVisible();
  await alice.goBack();
  await expect(alice).toHaveURL(aliceListing);
  await expect(listHeading(aliceProject.title)).toBeVisible();
  await expect(rowLink("Zeta loose note")).toHaveCount(0);
  await alice.goto(at());
  await expect(alice).toHaveURL(at());
  await expect(listHeading("Your Pages")).toBeVisible({ timeout: 60000 });
  await expect(rowLink("Alpha survey")).toBeVisible({ timeout: 30000 });
  complete("A Project's listing shows its Pages under its name, and Back restores it");

  await sortBy("Title");
  await expect(alice).toHaveURL(at("&sort=title"));
  await expect(rowLink("Zeta loose note")).toBeVisible();
  // The previous order shows, busy, until the title-sorted page lands.
  await expect(library).toHaveAttribute("aria-busy", "false");
  const titles = await library.locator(".index-row-link").allTextContents();
  assert.ok(
    titles.indexOf("Alpha survey") < titles.indexOf("Zeta loose note"),
    `title order: ${titles}`,
  );
  await expect(groupControl("By date")).toHaveAttribute("aria-disabled", "true");
  await sortBy("Last activity");
  await expect(alice).toHaveURL(at());
  await expect(groupControl("By date")).toHaveAttribute("aria-pressed", "true");
  await groupControl("By Project").click();
  await expect(alice).toHaveURL(at("&group=project"));
  const heading = (name) => alice.getByRole("heading", { level: 2, name: new RegExp(`^${name}`) });
  await expect(heading(aliceProject.title).getByRole("link")).toHaveAttribute(
    "href",
    `/project/${aliceProject.project_id}`,
  );
  // Her own Pages make two groups: the Project's and Loose Pages.
  await expect(heading("Loose Pages")).toBeVisible();
  await expect(heading("Shared with you")).toHaveCount(0);
  await expect(
    alice.getByRole("list", { name: aliceProject.title, exact: true }).getByRole("link", {
      name: "Alpha survey",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    alice
      .getByRole("list", { name: "Loose Pages", exact: true })
      .getByRole("link", { name: "Zeta loose note", exact: true }),
  ).toBeVisible();
  await alice.screenshot({ path: `${shots}/library-desktop-grouped-project.png` });
  // Fold the Project's group with a click, then open and fold it again from
  // the keyboard: its rows go, its count stays, and the fold survives a
  // reload.
  const groupToggle = (name) =>
    alice.locator(".library-group-toggle").filter({
      has: alice.locator(".library-group-label", { hasText: new RegExp(`^${name}$`) }),
    });
  const aliceGroup = groupToggle(aliceProject.title);
  const aliceCount = aliceGroup.locator(".library-group-count [aria-hidden=true]");
  await expect(aliceGroup).toHaveAttribute("aria-expanded", "true");
  const countOpen = await aliceCount.textContent();
  await aliceGroup.click();
  await expect(aliceGroup).toHaveAttribute("aria-expanded", "false");
  await expect(rowLink("Alpha survey")).toBeHidden();
  await expect(aliceCount).toHaveText(countOpen);
  // The groups come in the listing's order, so the keyboard reaches a heading
  // by its own Show Project link: Shift+Tab from the link is the heading.
  await alice
    .locator(".library-group-heading")
    .filter({ has: aliceGroup })
    .getByRole("link", { name: `Show Project ${aliceProject.title}` })
    .focus();
  await alice.keyboard.press("Shift+Tab");
  await expect(aliceGroup).toBeFocused();
  assert.notEqual(
    await aliceGroup.evaluate((element) => getComputedStyle(element).outlineStyle),
    "none",
    "a keyboard-focused heading shows its focus",
  );
  await alice.keyboard.press("Enter");
  await expect(aliceGroup).toHaveAttribute("aria-expanded", "true");
  await expect(rowLink("Alpha survey")).toBeVisible();
  await alice.keyboard.press(" ");
  await expect(aliceGroup).toHaveAttribute("aria-expanded", "false");
  await expect(rowLink("Alpha survey")).toBeHidden();
  await expect(groupToggle("Loose Pages")).toHaveAttribute("aria-expanded", "true");
  await expect(rowLink("Zeta loose note")).toBeVisible();
  await alice.mouse.move(0, 0);
  await still(alice);
  await alice.screenshot({ path: `${shots}/library-desktop-folded-light.png` });
  await alice.reload();
  await expect(groupToggle(aliceProject.title)).toHaveAttribute("aria-expanded", "false", {
    timeout: 60000,
  });
  await expect(groupToggle("Loose Pages")).toHaveAttribute("aria-expanded", "true");
  await expect(rowLink("Alpha survey")).toBeHidden();
  await alice.emulateMedia({ colorScheme: "dark" });
  await alice.reload();
  await expect(alice.locator("html")).toHaveClass(/dark/);
  await expect(groupToggle(aliceProject.title)).toHaveAttribute("aria-expanded", "false", {
    timeout: 60000,
  });
  await expect(rowLink("Zeta loose note")).toBeVisible();
  await still(alice);
  await alice.screenshot({ path: `${shots}/library-desktop-folded-dark.png` });
  await alice.emulateMedia({ colorScheme: "light" });
  await alice.reload();
  await expect(groupToggle("Loose Pages")).toHaveAttribute("aria-expanded", "true", {
    timeout: 60000,
  });
  await expect(groupToggle(aliceProject.title)).toHaveAttribute("aria-expanded", "false");
  await groupToggle(aliceProject.title).click();
  await expect(rowLink("Alpha survey")).toBeVisible();
  complete("Group headings fold by click and keyboard and survive a reload");
  await alice.reload();
  await expect(heading("Loose Pages")).toBeVisible({ timeout: 60000 });
  await expect(groupControl("By Project")).toHaveAttribute("aria-pressed", "true");
  await alice.goBack();
  await expect(alice).toHaveURL(at());
  await expect(groupControl("By date")).toHaveAttribute("aria-pressed", "true");
  await expect(heading("Today")).toBeVisible();
  await alice.goForward();
  await expect(alice).toHaveURL(at("&group=project"));
  await expect(heading("Loose Pages")).toBeVisible({ timeout: 60000 });
  complete("Sort by title, then group by Project; the address survives reload, Back and Forward");

  await groupControl("By Project").click();
  await expect(alice).toHaveURL(at("&group=none"));
  await expect(alice.locator(".library-group")).toHaveCount(0);
  await groupControl("By date").click();
  await expect(alice).toHaveURL(at());
  await expect(heading("Today")).toBeVisible();
  // Back and Forward over a grouping: the mounted library regroups the rows
  // it has, with nothing on the wire, and focus stays on the control.
  const groupMark = toolCalls.length;
  await groupControl("By date").focus();
  await alice.goBack();
  await expect(alice).toHaveURL(at("&group=none"));
  await expect(alice.locator(".library-group")).toHaveCount(0);
  await alice.goForward();
  await expect(alice).toHaveURL(at());
  await expect(heading("Today")).toBeVisible();
  await expect(groupControl("By date")).toBeFocused();
  assert.deepEqual(
    await listingsSince(groupMark),
    { list_pages: 0, list_projects: 0 },
    "a grouping on Back and Forward asks for nothing",
  );
  complete("Back and Forward over a grouping send no request and keep focus");
  // The editor loads its sub-pages independently of the document text.
  // Observe that request before measuring the library's Back navigation.
  const subPagesRequest = alice.waitForRequest((request) => {
    if (!isToolCall(request)) return false;
    const body = request.postDataJSON();
    return body.operation === "list_pages" && body.arguments?.parent_id === zeta.page_id;
  });
  await rowLink("Zeta loose note").click();
  await expect(alice).toHaveURL(pageAddress(origin, zeta.page_id));
  await expect(alice.locator("wg-content").first()).toContainText("Outside any Project.", {
    timeout: 30000,
  });
  await subPagesRequest;
  assert.equal(
    await titleInset(alice),
    projectPageInset,
    "a standalone Page keeps the same title inset",
  );
  const backMark = toolCalls.length;
  await alice.goBack();
  await expect(alice).toHaveURL(at());
  await expect(heading("Today")).toBeVisible({ timeout: 30000 });
  assert.deepEqual(
    await listingsSince(backMark),
    { list_pages: 1, list_projects: 1 },
    "Back from a Page lists the library once",
  );
  complete("Back from a Page lists the library once, painted from memory first");
  await still(alice);
  await alice.screenshot({ path: `${shots}/library-desktop-grouped-date.png` });
  // The head script picks the theme on load, so reload under a dark system.
  await alice.emulateMedia({ colorScheme: "dark" });
  await alice.reload();
  await expect(alice.locator("html")).toHaveClass(/dark/);
  await expect(heading("Today")).toBeVisible({ timeout: 60000 });
  await groupControl("By Project").click();
  await expect(heading("Loose Pages")).toBeVisible();
  await alice.screenshot({ path: `${shots}/library-desktop-dark.png` });
  await alice.emulateMedia({ colorScheme: "light" });
  // The shortcut opens on the grid, and the library's address drops it.
  await alice.goto(`${at("&group=project")}&grid=1`);
  const aliceDisplay = alice.getByRole("group", { name: "Display" });
  await expect(aliceDisplay.getByRole("button", { name: "Grid view" })).toHaveAttribute(
    "aria-pressed",
    "true",
    { timeout: 60000 },
  );
  await expect(
    alice
      .getByRole("list", { name: aliceProject.title, exact: true })
      .locator(".index-card")
      .getByRole("link", { name: "Alpha survey", exact: true }),
  ).toBeVisible();
  await expect(alice).toHaveURL(at("&group=project"));
  await aliceDisplay.getByRole("button", { name: "List view" }).click();
  await expect(alice.locator(".index-grid")).toHaveCount(0);
  complete("?grid=1 opens the library on the grid");
  await alice.reload();
  await expect(heading("Loose Pages")).toBeVisible({ timeout: 60000 });
  await expect(aliceDisplay.getByRole("button", { name: "List view" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await alice
    .getByRole("group", { name: "Display" })
    .getByRole("button", { name: "Grid view" })
    .click();
  await expect(
    alice.getByRole("list", { name: aliceProject.title, exact: true }).getByRole("link", {
      name: "Alpha survey",
      exact: true,
    }),
  ).toBeVisible();
  await alice.screenshot({ path: `${shots}/library-desktop-grid.png` });
  await alice.reload();
  await expect(aliceDisplay.getByRole("button", { name: "Grid view" })).toHaveAttribute(
    "aria-pressed",
    "true",
    { timeout: 60000 },
  );
  await alice
    .getByRole("group", { name: "Display" })
    .getByRole("button", { name: "List view" })
    .click();
  complete(
    "Date groups, a Page opened from them and Back, dark theme, and remembered display modes",
  );

  const alicePhone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    storageState: await aliceContext.storageState(),
  });
  const narrow = await alicePhone.newPage();
  phones.set("alice-phone", narrow);
  narrow.on("pageerror", (error) => report.errors.push(error.message));
  await narrow.goto(at("&group=project"));
  // The nav says Pages; on a phone the heading is for screen readers only.
  await expect(narrow.getByRole("heading", { level: 1, name: /^Your Pages/ })).toBeAttached({
    timeout: 60000,
  });
  await expect(narrow.getByRole("heading", { level: 2, name: /^Loose Pages/ })).toBeVisible({
    timeout: 30000,
  });
  await narrow.setViewportSize({ width: 320, height: 844 });
  const createButton = narrow.locator(NEW_MENU);
  const createBox = await createButton.boundingBox();
  assert.ok(createBox && createBox.x >= 0 && createBox.x + createBox.width <= 320, "New fits");
  assert.ok(await narrow.evaluate(() => document.documentElement.scrollWidth <= 320));
  const narrowHome = narrow.locator("main a.index-back-link");
  const narrowHomeBox = await narrowHome.boundingBox();
  assert.ok(
    narrowHomeBox && narrowHomeBox.x >= 0 && narrowHomeBox.x + narrowHomeBox.width <= 320,
    "the Home link fits",
  );
  const narrowHeadingBox = await narrow.locator(".library-list-heading h1").boundingBox();
  assert.ok(
    narrowHeadingBox &&
      narrowHeadingBox.x >= 0 &&
      narrowHeadingBox.x + narrowHeadingBox.width <= 320,
    "the list's name and count fit",
  );
  await narrow.setViewportSize({ width: 641, height: 844 });
  const searchBox = await narrow.getByRole("search").boundingBox();
  const inboxBox = await narrow.getByRole("link", { name: /^Inbox/ }).boundingBox();
  assert.ok(searchBox && searchBox.width >= 120, "Search remains wide enough to type");
  assert.ok(
    inboxBox && searchBox.x + searchBox.width <= inboxBox.x,
    "Inbox clears the search field",
  );
  await narrow.setViewportSize({ width: 390, height: 844 });
  const width = await narrow.evaluate(() => [
    document.documentElement.scrollWidth,
    window.innerWidth,
  ]);
  assert.ok(width[0] <= width[1], `the library scrolls sideways on a phone: ${width}`);
  for (const control of [
    narrowHome,
    sortSegment(narrow, "Last activity"),
    sortSegment(narrow, "Title"),
    narrow.locator(NEW_MENU),
    narrow.getByRole("button", { name: "Grid view", exact: true }),
    narrow.getByRole("button", { name: "List view", exact: true }),
  ]) {
    const box = await control.boundingBox();
    assert.ok(box.height >= 44, `a phone control is ${box.height}px tall`);
  }
  const clipped = await narrow
    .locator(".library-sort-switch button")
    .evaluateAll((values) =>
      values.filter((value) => value.scrollWidth > value.clientWidth).map((v) => v.textContent),
    );
  assert.deepEqual(clipped, [], "the phone's Sort segments show their whole labels");
  await still(narrow);
  await narrow.screenshot({ path: `${shots}/library-phone.png` });
  await sortSegment(narrow, "Title").tap();
  await expect(sortSegment(narrow, "Title")).toHaveAttribute("aria-pressed", "true");
  await narrow.screenshot({ path: `${shots}/library-phone-sort-title.png` });
  await expect(narrow).toHaveURL(at("&sort=title&group=project"));
  const dashboardSearch = narrow.getByRole("searchbox", { name: "Search Pages" });
  await dashboardSearch.fill("Alpha survey");
  await expect(narrow.getByRole("link", { name: "Alpha survey", exact: true })).toBeVisible();
  await expect(narrow.getByRole("link", { name: "Zeta loose note", exact: true })).toBeHidden();
  await narrow.getByRole("link", { name: /^Inbox/ }).tap();
  await expect(narrow).toHaveURL(`${origin}/inbox`);
  await expect(dashboardSearch).toHaveValue("");
  await narrow.locator("main").getByRole("link", { name: "Home", exact: true }).tap();
  await expect(narrow).toHaveURL(`${origin}/`);
  await expect(
    narrow.locator("main.library-home .home").getByRole("link", { name: /Zeta loose note/ }),
  ).toBeVisible();
  complete("Opening Inbox clears library search and the Home link returns to Home");
  await alicePhone.close();
  phones.delete("alice-phone");
  complete("The library on a phone: no sideways scroll, 44px controls, and a menu sheet");
  await aliceContext.close();
  phones.delete("alice");
  const intoProject = await mcp("editor", "create_page", {
    title: "Not hers",
    project_id: project.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(intoProject.isError, true, "alice can't create at the Project's top level");
  assert.equal(intoProject.body.code, "project_not_found");
  const underRoadmap = await mcp("editor", "create_page", {
    title: "Not hers",
    parent_id: roadmap.page_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(underRoadmap.isError, true, "alice can't create under a Page she edits");
  assert.equal(underRoadmap.body.code, "parent_unavailable");
  complete(
    "A shared editor sees no create affordances in someone else's Project, and the API refuses her creates",
  );

  // Project members: alice is the Project's editor and bob its viewer. Alice
  // adds Pages, which the owner owns; bob is refused and sees no New Page.
  const teamTitle = "Team notes " + Date.now();
  const team = await ok("owner", "manage_project", {
    action: "create",
    title: teamTitle,
    description: "Where the team writes.",
    nonce: crypto.randomUUID(),
  });
  let teamRevision = 0;
  for (const [email, role] of [
    ["alice@localhost", "editor"],
    ["bob@localhost", "viewer"],
  ]) {
    const invited = await share("manage_project_access", {
      project_id: team.project_id,
      action: "invite",
      email,
      role,
      expected_revision: teamRevision,
      nonce: crypto.randomUUID(),
    });
    teamRevision = invited.revision;
  }
  assert.equal(
    (await ok("editor", "list_projects", { project_id: team.project_id })).role,
    "editor",
  );
  assert.equal(
    (await ok("viewer", "list_projects", { project_id: team.project_id })).role,
    "viewer",
  );
  const aliceTop = await ok("editor", "create_page", {
    title: "Alice's agenda",
    markdown: "Added by a Project editor.",
    project_id: team.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(aliceTop.project_id, team.project_id);
  const aliceChild = await ok("editor", "create_page", {
    title: "Alice's follow-ups",
    parent_id: aliceTop.page_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(aliceChild.parent_id, aliceTop.page_id);
  const teamPages = await ok("owner", "list_pages", { project_id: team.project_id });
  assert.ok(
    [aliceTop.page_id, aliceChild.page_id].every((id) =>
      teamPages.pages.some((page) => page.page_id === id),
    ),
    "the owner lists the Pages alice added",
  );
  const bobCreate = await mcp("viewer", "create_page", {
    title: "Not his",
    project_id: team.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(bobCreate.isError, true);
  assert.equal(bobCreate.body.code, "project_create_forbidden");
  const memberTab = async (email) => {
    const memberContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await memberContext.addInitScript(hideRail);
    const tab = await memberContext.newPage();
    tab.on("pageerror", (error) => report.errors.push(error.message));
    const login = await memberContext.request.get(`${origin}/api/auth/login`, {
      maxRedirects: 0,
    });
    const authorizeMember = new URL(login.headers().location);
    authorizeMember.searchParams.set("login_hint", email);
    await tab.goto(authorizeMember.href, { waitUntil: "domcontentloaded", timeout: 60000 });
    await expect(tab.locator(".account-actions")).toBeVisible({
      timeout: 60000,
    });
    await tab.goto(`${origin}/project/${team.project_id}?doc=1`);
    await expect(tab.locator("wg-content").first()).toContainText("Where the team writes.", {
      timeout: 30000,
    });
    const teamList = tab.getByRole("navigation", { name: `Pages in ${teamTitle}` });
    await expect(teamList.getByRole("link", { name: "Alice's agenda" })).toBeVisible({
      timeout: 30000,
    });
    return { memberContext, tab, teamList };
  };
  {
    const { memberContext, tab, teamList } = await memberTab("bob@localhost");
    await teamList.getByRole("button", { name: /\d+ Pages?/ }).click();
    await expect(teamList.getByRole("button", { name: "New Page" })).toHaveCount(0);
    // A viewer's Project listing makes no Page: no New Page in its head.
    await tab.goto(`${origin}/project/${team.project_id}`);
    await expect(tab.locator(".library-project-banner button.library-project-about")).toBeVisible();
    await expect(tab.locator(".library-project-banner h1")).toBeVisible();
    await expect(tab.getByRole("button", { name: "New Page", exact: true })).toHaveCount(0);
    await memberContext.close();
  }
  {
    const { memberContext, tab, teamList } = await memberTab("alice@localhost");
    await teamList.getByRole("button", { name: /\d+ Pages?/ }).click();
    const newPage = teamList.getByRole("button", { name: "New Page" });
    await expect(newPage).toBeVisible({ timeout: 30000 });
    await tab.screenshot({ path: `${output}/project-editor-new-page.png` });
    await newPage.click();
    await expect(tab).toHaveURL(/\/p\/[0-9a-f-]{36}(?:\/[A-Za-z0-9_-]+)?$/, { timeout: 30000 });
    const created = pageIdOf(tab.url());
    await expect(tab.getByLabel("Page title")).toBeFocused({ timeout: 30000 });
    // A Page alice added offers New sub-page to her too, and no Move or Trash.
    await tab.locator('summary[aria-label="Document actions"]').click();
    const actions = tab.locator(".document-actions .menu-popover").getByRole("button");
    await expect(actions.filter({ hasText: "New sub-page" })).toBeVisible({ timeout: 30000 });
    await expect(actions.filter({ hasText: "Move to Trash" })).toHaveCount(0);
    await tab.locator('summary[aria-label="Document actions"]').click();
    const listedTeam = await ok("owner", "list_pages", { project_id: team.project_id });
    assert.ok(
      listedTeam.pages.some((page) => page.page_id === created),
      "the owner lists the Page alice added in the browser",
    );
    await memberContext.close();
  }
  complete(
    "A Project editor adds Pages from the Project view and over MCP; the owner owns them, and a viewer sees no New Page",
  );

  const fresh = await phoneContext.newPage();
  phones.set("fresh", fresh);
  const freshChunks = [];
  fresh.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/chunks/")) freshChunks.push(pathname);
  });
  await fresh.goto(`${origin}/`);
  const freshCover = fresh
    .locator("main.library-home")
    .getByRole("link", { name: title, exact: true });
  await expect(freshCover).toBeVisible({ timeout: 60000 });
  await expect.poll(() => freshChunks.includes(editorChunk), { timeout: 30000 }).toBe(true);
  // From that fresh Home load, which warms the editor, into the Project
  // and one of its Pages: an agent's caret shows.
  // The row leads to the Project's listing, whose intro links its content.
  await freshCover.tap();
  await expect(fresh).toHaveURL(projectListingAddress(origin, project.project_id));
  await fresh.locator("a.library-project-edit").tap();
  const inProject = fresh.getByRole("navigation", { name: `Pages in ${title}` });
  await expect(fresh.locator("wg-content").first()).toContainText("Where the launch lives.");
  await inProject.getByRole("button", { name: /\d+ Pages?/ }).tap();
  await inProject.getByRole("link", { name: "Roadmap" }).tap();
  await expect(fresh).toHaveURL(pageAddress(origin, roadmap.page_id));
  await expect(fresh.locator("wg-content").first()).toContainText("What ships when.", {
    timeout: 30000,
  });
  await agentEdits(fresh, roadmap.page_id, "What ships when.", "What ships when, and why.");
  await fresh.goBack();
  await expect(fresh).toHaveURL(projectAddress(origin, project.project_id));
  await fresh.goBack();
  await expect(fresh).toHaveURL(projectListingAddress(origin, project.project_id));
  await fresh.goBack();
  await expect(fresh).toHaveURL(`${origin}/`);
  await expect(fresh.locator(".index-nav")).toHaveCount(0);
  await expect(fresh.locator(".pages-trigger")).toHaveCount(0);
  await expect(fresh.getByRole("searchbox", { name: "Search Pages" })).toBeVisible();
  const freshNew = await fresh.locator(NEW_MENU).boundingBox();
  assert.ok(freshNew && freshNew.height >= 44, "Pages library: New is a 44px touch target");
  await oneLineButton(
    fresh.getByRole("navigation", { name: "Lists" }),
    "Trash",
    "Pages library",
    "link",
  );
  await fresh.screenshot({ path: `${output}/pages-library-mobile.png` });
  await phoneContext.close();
  complete(
    "A fresh Home load starts the editor after the session answer, a Page in its Project shows an agent's caret, and Back returns to the Pages library",
  );

  // Agent caret glide (viewer/caret-glide.ts), an experiment behind ?glide=1.
  // The owner tab keeps the default and must not change; a second tab opts in.
  const glidePage = await ok("owner", "create_page", {
    title: "Glide",
    markdown: Array.from(
      { length: 9 },
      (_, index) => `Paragraph ${index + 1}. Room for an agent caret to travel between writes.`,
    ).join("\n\n"),
    nonce: crypto.randomUUID(),
  });
  const glider = await context.newPage();
  glider.on("pageerror", (error) => report.errors.push(error.message));
  await owner.goto(`${origin}/p/${glidePage.page_id}`);
  await glider.goto(`${origin}/p/${glidePage.page_id}?glide=1`);
  for (const tab of [owner, glider]) {
    await expect(tab.locator("wg-content").first()).toContainText("Paragraph 9.", {
      timeout: 30000,
    });
    await watchGlide(tab);
  }
  const glideWrite = async (matchText, replacement) => {
    const read = await ok("owner", "read_page", {
      page_id: glidePage.page_id,
      search: [matchText],
      context_nodes: 0,
    });
    await ok("owner", "edit_page", {
      page_id: glidePage.page_id,
      revision: read.revision,
      nonce: crypto.randomUUID(),
      operations: [
        {
          op: "replace_match",
          node_id: read.blocks[0].nodes[0],
          match_text: matchText,
          replacement,
        },
      ],
    });
    for (const tab of [owner, glider])
      await expect(tab.locator("wg-content").first()).toContainText(replacement, {
        timeout: 30000,
      });
  };
  await glideWrite("Paragraph 2.", "Paragraph 2 holds the first agent write!");
  await expect
    .poll(() => caretAtEnd(glider, "the first agent write!"), { timeout: 30000 })
    .toBe(true);
  assert.deepEqual(
    await glideLog(glider),
    { ghosts: 0, glides: 0 },
    "a first caret does not glide",
  );
  await glideWrite("Paragraph 8.", "Paragraph 8 was rewritten by the agent!");
  await expect.poll(() => glideLog(glider), { timeout: 30000 }).toEqual({ ghosts: 1, glides: 1 });
  await expect
    .poll(() => caretAtEnd(glider, "rewritten by the agent!"), { timeout: 30000 })
    .toBe(true);
  await expect(glider.locator(".agent-caret-ghost")).toHaveCount(0, { timeout: 5000 });
  await expect(glider.locator(".wordgard-caret-layer [data-glide]")).toHaveCount(1);
  complete("With ?glide=1 an agent caret glides to its next write and leaves a fading ghost");

  await expect
    .poll(() => caretAtEnd(owner, "rewritten by the agent!"), { timeout: 30000 })
    .toBe(true);
  assert.deepEqual(await glideLog(owner), { ghosts: 0, glides: 0 });
  await expect(owner.locator(".agent-caret-ghosts")).toHaveCount(0);
  await expect(owner.locator("[data-glide]")).toHaveCount(0);
  complete("Without the flag the same writes move the caret with no glide and no ghost");

  // Pause the next glide as it starts, then step it at fixed times for review.
  await glider.evaluate(() => {
    window.__glide.pause = true;
  });
  await glideWrite("Paragraph 4.", "Paragraph 4 takes the third write!");
  await expect.poll(() => glideLog(glider), { timeout: 30000 }).toEqual({ ghosts: 2, glides: 2 });
  for (const [index, ms] of [0, 70, 140, 210, 280, 600].entries()) {
    await glider.evaluate((ms) => {
      for (const animation of window.__glide.paused)
        animation.currentTime = Math.min(ms, animation.effect.getTiming().duration);
    }, ms);
    await glider
      .locator(".wordgard-editor")
      .first()
      .screenshot({ path: `${output}/glide-${index + 1}-${ms}ms.png` });
  }
  await glider.evaluate(() => {
    for (const animation of window.__glide.paused) animation.finish();
  });
  await expect
    .poll(() => caretAtEnd(glider, "takes the third write!"), { timeout: 30000 })
    .toBe(true);
  await glider.close();
  complete("A paused glide steps from the old position to the new one for screenshots");

  await ok("owner", "list_pages");
  const trashPage = (pageId) =>
    ok("owner", "read_page", { page_id: pageId, include_content: false }).then((read) =>
      mcp("owner", "delete_page", {
        page_id: pageId,
        revision: read.revision,
        nonce: crypto.randomUUID(),
      }),
    );
  const blocked = await trashPage(roadmap.page_id);
  assert.equal(blocked.isError, true);
  assert.equal(blocked.body.code, "page_has_children");
  for (const pageId of [plan.page_id, roadmap.page_id]) {
    const trashed = await trashPage(pageId);
    assert.equal(trashed.isError, false, JSON.stringify(trashed.body));
    assert.equal(trashed.body.state, "trashed");
  }
  const protectedContent = await trashPage(project.document_id);
  assert.equal(protectedContent.isError, true);
  assert.equal(protectedContent.body.code, "project_content_protected");
  const restoreKey = () => crypto.randomUUID();
  const planBack = await ok("owner", "restore_page", {
    page_id: plan.page_id,
    nonce: restoreKey(),
  });
  assert.equal(
    planBack.parent_id,
    null,
    "its parent is in Trash, so it returns to the Project's top level",
  );
  assert.equal(planBack.project_id, project.project_id);
  const roadmapBack = await ok("owner", "restore_page", {
    page_id: roadmap.page_id,
    nonce: restoreKey(),
  });
  assert.equal(roadmapBack.restored, true);
  const top = await ok("owner", "list_pages", { project_id: project.project_id, parent_id: null });
  for (const pageId of [roadmap.page_id, plan.page_id])
    assert.ok(top.pages.some((page) => page.page_id === pageId));
  complete(
    "Trash refused a parent with sub-pages, preserved Project content, and restore relocated a child",
  );

  // move_page nests the restored Page under its old parent again, in one
  // Catalog write: the listing and the breadcrumbs follow, and its heads
  // don't change.
  const planHeads = (
    await ok("owner", "read_page", { page_id: plan.page_id, include_content: false })
  ).revision;
  const moveKey = () => crypto.randomUUID();
  // Roadmap is shared, so the move shares the Page: an API key is refused and
  // the person does it.
  const nest = { page_id: plan.page_id, parent_id: roadmap.page_id, position: "first" };
  const keyed = await mcp("owner", "move_page", { ...nest, nonce: moveKey() });
  assert.equal(keyed.isError, true);
  assert.equal(keyed.body.code, "sharing_not_allowed");
  const moved = await share("move_page", { ...nest, nonce: moveKey() });
  assert.equal(moved.parent_id, roadmap.page_id);
  assert.equal(moved.project_id, project.project_id);
  assert.ok(Number.isSafeInteger(moved.location_revision) && moved.location_revision >= 1);
  assert.equal(moved.url, pageUrl(origin, { page_id: plan.page_id, title: moved.title }));
  const nestedAgain = await ok("owner", "list_pages", { parent_id: roadmap.page_id });
  assert.deepEqual(
    nestedAgain.pages.map((page) => [page.page_id, page.parent_id, page.position]),
    [[plan.page_id, roadmap.page_id, moved.position]],
  );
  const movedRead = await ok("owner", "read_page", {
    page_id: plan.page_id,
    include_content: false,
  });
  assert.deepEqual(movedRead.revision, planHeads, "a move changes no Page revision");
  assert.deepEqual(
    movedRead.breadcrumbs.map((crumb) => [crumb.kind, crumb.title]),
    [
      ["project", title],
      ["page", "Roadmap"],
    ],
  );
  const contentMove = await mcp("owner", "move_page", {
    page_id: project.document_id,
    parent_id: roadmap.page_id,
    nonce: moveKey(),
  });
  assert.equal(contentMove.isError, true);
  assert.equal(contentMove.body.code, "project_content_protected");
  const cycle = await mcp("owner", "move_page", {
    page_id: roadmap.page_id,
    parent_id: plan.page_id,
    nonce: moveKey(),
  });
  assert.equal(cycle.body.code, "placement_cycle");
  complete("move_page nested a Page under a shared one for its owner, not for an API key");

  // A person creates a Project from the header's New menu, then moves a loose Page into
  // it from the Page's menu on a phone. The Page keeps its heads, its sub-page
  // follows, and it moves on to Your items and back over MCP.
  const notesTitle = "Conference notes " + Date.now();
  await owner.goto(`${origin}/`);
  await owner.locator(NEW_MENU).click();
  await owner
    .locator("header details.header-new .menu-popover")
    .getByRole("button", { name: "Project", exact: true })
    .click();
  const creator = owner.getByRole("dialog", { name: "New Project" });
  await creator.getByLabel("Title").fill(notesTitle);
  await creator.getByLabel(/Description/).fill("Talks and hallway notes.");
  await owner.screenshot({ path: `${output}/new-project-dialog.png` });
  await creator.getByRole("button", { name: "Create Project" }).click();
  await expect(owner.getByLabel("Page title")).toHaveValue(notesTitle, { timeout: 30000 });
  await expect(owner).toHaveURL(/\/project\/prj_[0-9a-f-]+(\/[A-Za-z0-9_-]+)?\?doc=1$/);
  const notesProject = (await ok("owner", "list_projects")).projects.find(
    (entry) => entry.title === notesTitle,
  );
  assert.ok(notesProject, "the dialog created the Project through create_project");
  assert.equal(notesProject.description, "Talks and hallway notes.");
  // A new Project opens its editable content and a tree with only New Page.
  await expect(owner.locator("wg-content").first()).toContainText("Talks and hallway notes.");
  await expect(owner.locator("wg-content").first()).toHaveAttribute("contenteditable", "true");
  const emptyTree = owner.getByRole("navigation", { name: `Pages in ${notesTitle}` });
  await expect(emptyTree.getByRole("link")).toHaveCount(0);
  await expect(owner.getByRole("button", { name: "New Page", exact: true })).toHaveCount(1);
  await expect(emptyTree.getByRole("button", { name: "New Page" })).toBeVisible();
  await expect(owner.locator(".project-eyebrow")).toHaveText("Project");
  await owner.screenshot({ path: `${output}/project-empty.png` });
  complete("New Project opened editable content and an empty tree with one New Page action");

  const loose = await ok("owner", "create_page", {
    title: "Keynote",
    markdown: "Opening remarks.",
    nonce: crypto.randomUUID(),
  });
  const looseChild = await ok("owner", "create_page", {
    title: "Keynote Q&A",
    parent_id: loose.page_id,
    nonce: crypto.randomUUID(),
  });
  const looseHeads = (
    await ok("owner", "read_page", { page_id: loose.page_id, include_content: false })
  ).revision;
  const moverContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    storageState: await context.storageState(),
  });
  const movePhone = await moverContext.newPage();
  phones.set("move", movePhone);
  movePhone.on("pageerror", (error) => report.errors.push(error.message));
  await movePhone.goto(`${origin}/p/${loose.page_id}`);
  await expect(movePhone.locator("wg-content").first()).toContainText("Opening remarks.", {
    timeout: 30000,
  });
  await movePhone.getByRole("button", { name: "More page actions" }).first().click();
  await movePhone.getByRole("menuitem", { name: "Move to…" }).click();
  const mover = movePhone.getByRole("dialog", { name: /^Move/ });
  await expect(mover.getByLabel("Move to")).toHaveValue("your-items");
  await mover.getByLabel("Move to").selectOption({ label: notesTitle });
  await expect(mover.getByLabel(/Under/)).toBeEnabled({ timeout: 30000 });
  await movePhone.screenshot({ path: `${output}/move-dialog-phone.png` });
  await mover.getByRole("button", { name: "Move", exact: true }).click();
  await expect(mover).toBeHidden({ timeout: 30000 });
  await expect(movePhone.getByRole("navigation", { name: "Breadcrumbs" })).toContainText(
    notesTitle,
    {
      timeout: 30000,
    },
  );
  const notesPages = await ok("owner", "list_pages", { project_id: notesProject.project_id });
  for (const pageId of [loose.page_id, looseChild.page_id])
    assert.ok(
      notesPages.pages.some((entry) => entry.page_id === pageId),
      "the Page and its sub-page are in the Project",
    );
  assert.deepEqual(
    (await ok("owner", "read_page", { page_id: loose.page_id, include_content: false })).revision,
    looseHeads,
    "a move changes no Page revision",
  );
  await moverContext.close();
  phones.delete("move");
  complete("Move to… on a phone moved a Page from Your items into the new Project");

  const across = await share("move_page", {
    page_id: loose.page_id,
    parent_id: roadmap.page_id,
    nonce: moveKey(),
  });
  assert.equal(across.project_id, project.project_id, "Project to Project");
  const out = await ok("owner", "move_page", {
    page_id: loose.page_id,
    project_id: null,
    nonce: moveKey(),
  });
  assert.equal(out.project_id, null, "Project to Your items");
  assert.equal(out.parent_id, null);
  assert.equal(out.descendants, 1);
  const missing = await mcp("owner", "move_page", {
    page_id: loose.page_id,
    nonce: moveKey(),
  });
  assert.equal(missing.body.code, "move_destination_required");
  complete("move_page moved the Page between Projects, and out to Your items over MCP");

  // A real browser claims an email invitation, stays connected across one full
  // 60-second Project lease via alarm renewal, then closes immediately on
  // event-driven Project revocation push. Capture protocol facts only.
  const leaseProject = await ok("owner", "manage_project", {
    action: "create",
    title: "Inherited lease fixture",
    nonce: crypto.randomUUID(),
  });
  const leasePage = await ok("owner", "create_page", {
    title: "Inherited lease Page",
    markdown: "Shared through the Project only.",
    project_id: leaseProject.project_id,
    nonce: crypto.randomUUID(),
  });
  const grant = await share("get_project_access", { project_id: leaseProject.project_id });
  await share("manage_project_access", {
    project_id: leaseProject.project_id,
    action: "invite",
    email: "alice@localhost",
    role: "editor",
    expected_revision: grant.revision,
    nonce: crypto.randomUUID(),
  });
  const leaseContext = await browser.newContext();
  await leaseContext.addInitScript(() => {
    window.__leaseEvents = [];
    window.__leaseHold = null;
    let sequence = 0;
    const Base = WebSocket;
    window.WebSocket = class extends Base {
      constructor(...args) {
        super(...args);
        this.fixtureId = ++sequence;
        for (const name of ["open", "close"])
          this.addEventListener(name, (event) => {
            window.__leaseEvents.push({
              name,
              id: this.fixtureId,
              at: Date.now(),
              ...(name === "close" && { code: event.code, reason: event.reason }),
            });
          });
      }
      send(bytes) {
        // Hold only the admitted connection under test, never a fresh handshake.
        if (this.fixtureId !== window.__leaseHold) super.send(bytes);
      }
    };
  });
  const member = await leaseContext.newPage();
  phones.set("project-member", member);
  member.on("pageerror", (error) => report.errors.push(error.message));
  const memberLogin = await leaseContext.request.get(`${origin}/api/auth/login`, {
    maxRedirects: 0,
  });
  const memberAuthorize = new URL(memberLogin.headers().location);
  memberAuthorize.searchParams.set("login_hint", "alice@localhost");
  await member.goto(memberAuthorize.href, { waitUntil: "domcontentloaded" });
  await expect(member.locator(".account-actions")).toBeVisible();
  // The app shell can paint before the signed-in browser has listed its Projects.
  // Opening the invitation's Project waits for the normal claim on Project access.
  await member.goto(`${origin}/project/${leaseProject.project_id}?doc=1`);
  await expect(
    member.getByRole("link", { name: "Inherited lease Page", exact: true }),
  ).toBeVisible();
  const claimed = await share("get_project_access", { project_id: leaseProject.project_id });
  const memberPrincipal = (await browserApi(member, "/api/auth/session")).body.identity.principal;
  assert.equal(claimed.members[memberPrincipal]?.role, "editor");
  assert.equal(claimed.invites.length, 0, "verified login claims the Project email invitation");
  await member.goto(`${origin}/p/${leasePage.page_id}`);
  const leaseContent = member.locator(".page-block wg-content").first();
  await expect(leaseContent).toHaveAttribute("contenteditable", "true");
  await expect(member.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  const events = () => member.evaluate(() => window.__leaseEvents);
  const openedBefore = (await events()).filter((event) => event.name === "open").length;
  const closedBefore = (await events()).filter((event) => event.name === "close").length;
  // Wait past one full 60-second Project lease and OIDC re-check; alarm-driven
  // in-place renewal keeps the hibernated socket open without closing.
  await member.waitForTimeout(62000);
  const afterLease = await events();
  assert.equal(
    afterLease.filter((event) => event.name === "close").length,
    closedBefore,
    "in-place Project lease renewal keeps the socket open across the 60-second boundary",
  );
  assert.equal(afterLease.filter((event) => event.name === "open").length, openedBefore);
  await expect(leaseContent).toHaveAttribute("contenteditable", "true");
  await expect(member.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  await expect(member.getByText(/Server unreachable|Sign in again/)).toHaveCount(0);
  report.projectLease = { cycles: afterLease };
  complete(
    "An accepted Project editor stayed connected across the 60-second lease boundary without closing",
  );
  await member.evaluate(() => {
    window.__leaseHold = window.__leaseEvents.filter((event) => event.name === "open").at(-1).id;
  });
  await leaseContent.click();
  await member.keyboard.press("End");
  await member.keyboard.insertText(" Unsynced lease recovery.");
  await expect(leaseContent).toContainText("Unsynced lease recovery.");
  const latestAccess = await share("get_project_access", {
    project_id: leaseProject.project_id,
  });
  const revokedAt = Date.now();
  await share("manage_project_access", {
    project_id: leaseProject.project_id,
    action: "set_role",
    principal: memberPrincipal,
    role: null,
    expected_revision: latestAccess.revision,
    nonce: crypto.randomUUID(),
  });
  await expect(member.getByRole("heading", { name: "You no longer have access" })).toBeVisible({
    timeout: 17000,
  });
  report.projectLease.revocation_ms = Date.now() - revokedAt;
  assert.ok(
    report.projectLease.revocation_ms <= 15000,
    "event-driven Project revocation push closes the live socket promptly",
  );
  await expect(leaseContent).toHaveCount(0);
  const downloaded = member.waitForEvent("download");
  await member.getByRole("button", { name: /^Download .*local cop/ }).click();
  const download = await downloaded;
  assert.match(await readFile(await download.path(), "utf8"), /Unsynced lease recovery/);
  report.projectLease.finalEvents = await events();
  await member.screenshot({ path: `${output}/project-lease-revoked.png` });
  await leaseContext.close();
  phones.delete("project-member");
  complete(
    "Project revocation stopped the live member within the lease bound and preserved the unsynced draft download",
  );
  report.cleaned = true;
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack || error.message;
  if (owner)
    await owner.screenshot({ path: `${output}/failure-owner.png`, fullPage: true }).catch(() => {});
  for (const [name, tab] of phones) {
    await tab.screenshot({ path: `${output}/failure-${name}.png`, fullPage: true }).catch(() => {});
    await tab
      .content()
      .then((html) => writeFile(`${output}/failure-${name}.html`, html))
      .catch(() => {});
  }
  throw error;
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
