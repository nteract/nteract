// List head, Project listing head, Search dedup, and Inbox E2E.
// Covers the real browser interactions and layout invariants of the list
// screens and the inbox:
//   1. All Pages opens with a Home link, its name and count; the header's New
//      menu makes Pages; no tab row and no Project bar. Active segmented controls
//      (By date / By Project, Grid / List) keep their highlight fill on hover,
//      no row Copy link or toolbar Collapse-all button renders, and Last
//      activity aligns flush with the right edge.
//   2. A Project's listing has a plain head: the Home link, the Project's
//      name, its description cut to a few lines with the link to its own
//      content. The header's New menu makes the Page in the Project. No
//      box, close button or other buttons. It reads at 1280px
//      and at 390px without sideways overflow.
//   3. Header omni-search (`/` shortcut) deduplicates Pages already in "In the
//      text" from "In titles" and renders Matching Projects on the editorial
//      list rhythm, each a link to its Project.
//   4. Trash keeps the list column, opens with no stale query, and a header
//      search typed there returns to the list with the query.
//   5. Redesigned /inbox renders underline tabs, transparent resolved rows in
//      dark mode, aligned avatars, single check icon on Resolved pills, and
//      the quoted passage for both text selections and whole-node comments.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import {
  createMcpClient,
  createSharer,
  createStepLogger,
  launchSmokeBrowser,
  keepListView,
  signIn as signInLocal,
  smokeEnv,
} from "./smoke-harness.ts";
import { pageIdOf } from "./page-address.mjs";

interface DashboardReport {
  completed: string[];
  errors: string[];
  cleaned: boolean;
  failure: string | null;
}

interface ProjectSeed {
  project_id: string;
  title: string;
  description: string;
}

const { origin, output, keys } = await smokeEnv({
  defaultOutput: "/tmp/pages-dashboard-e2e",
  requireKeys: true,
  keyHint: "Run through local-sharing-e2e.mjs --dashboard for fixture API keys",
});
const report: DashboardReport = { completed: [], errors: [], cleaned: false, failure: null };
const complete = createStepLogger("Dashboard E2E", report);

const callMcp = createMcpClient({ origin, keys, driver: "Dashboard E2E agent" });
async function mcp(
  operation: string,
  args: Record<string, unknown> = {},
  who = "owner",
): Promise<any> {
  const { isError, body } = await callMcp(who, operation, args);
  assert.notEqual(isError, true, `${who} ${operation}: ${JSON.stringify(body)}`);
  return body;
}

const nonce = () => crypto.randomUUID();

const browser = await launchSmokeBrowser({ isolateNetwork: true });
const share = createSharer(browser, origin);
const openPages: Page[] = [];

try {
  // Seed 7 Projects, including one with a long name and multi-line
  // description and one whose name matches "Quartz".
  const projectSpecs = [
    { title: "Alpha Studio", description: "Design critiques and layout notes." },
    { title: "Beta Systems", description: "Runtime diagnostics." },
    { title: "Gamma Data", description: "Benchmarks and traces." },
    { title: "Delta Ops", description: "Deployments and checklists." },
    { title: "Epsilon Empty", description: "Empty Project with zero Pages." },
    {
      title: "Quartz Field Guide",
      description: "Notes matching the Quartz search query across Projects and Pages.",
    },
    {
      title: "Tinker and Inkling Experiments",
      description:
        "Personal Tinker training runs, Inkling local setup, evaluation sweeps, and the Klondike experiments tracked across weekly notes.",
    },
  ];
  const projects: ProjectSeed[] = [];
  for (const spec of projectSpecs) {
    const created = await mcp("manage_project", {
      action: "create",
      title: spec.title,
      description: spec.description,
      nonce: nonce(),
    });
    projects.push({ ...spec, project_id: created.project_id });
  }
  const tinkerProject = projects.find((p) => p.title === "Tinker and Inkling Experiments");
  const quartzProject = projects.find((p) => p.title === "Quartz Field Guide");
  assert.ok(tinkerProject && quartzProject);

  // Create Pages:
  // - One inside Tinker and Inkling Experiments
  // - One matching "Quartz" in BOTH title and body ("Quartz notes")
  // - One matching "Quartz" in title ONLY ("Quartz index")
  // - One trashed Page so Trash has content
  const tinkerPage = await mcp("create_page", {
    title: "Klondike sweep log",
    project_id: tinkerProject.project_id,
    markdown: "Training checkpoint summary and loss curve notes.",
    nonce: nonce(),
  });
  const quartzBoth = await mcp("create_page", {
    title: "Quartz notes",
    project_id: quartzProject.project_id,
    markdown:
      "## Field observations\n\nQuartz samples collected along the ridge showed clean fractures.",
    nonce: nonce(),
  });
  await mcp("create_page", {
    title: "Quartz index",
    markdown: "Catalog links and archive inventory.",
    nonce: nonce(),
  });
  const trashedPage = await mcp("create_page", {
    title: "Retired scratchpad",
    markdown: "Temporary notes.",
    nonce: nonce(),
  });
  await mcp("delete_page", { page_id: trashedPage.page_id, nonce: nonce() });

  // Share Quartz notes directly with editor (user:alice@localhost) and create
  // three Inbox threads: (1) open with a quoted passage, (2) resolved with a
  // quoted passage (unread + resolved), and (3) open with the whole node quoted.
  const editorList = await mcp("list_pages", { limit: 1 }, "editor");
  const alicePrincipal = editorList.principal;
  assert.ok(alicePrincipal, "expected editor principal from list_pages");
  await share("manage_page_access", {
    page_id: quartzBoth.page_id,
    action: "set_role",
    principal: alicePrincipal,
    role: "editor",
    expected_revision: 0,
    nonce: nonce(),
  });
  const readQuartz = await mcp(
    "read_page",
    { page_id: quartzBoth.page_id, search: ["Quartz samples"], context_nodes: 0 },
    "editor",
  );
  const quartzNodeId = readQuartz.blocks[0]?.nodes?.[0];
  assert.ok(quartzNodeId, "expected paragraph node in Quartz notes");
  await mcp(
    "manage_page_comment",
    {
      page_id: quartzBoth.page_id,
      action: "add",
      node_id: quartzNodeId,
      selected_text: "Quartz samples",
      revision: readQuartz.revision,
      body: "Can we verify the sample count before publishing?",
      nonce: nonce(),
    },
    "editor",
  );
  const readFractures = await mcp(
    "read_page",
    { page_id: quartzBoth.page_id, search: ["clean fractures"], context_nodes: 0 },
    "editor",
  );
  const resolvedAdd = await mcp(
    "manage_page_comment",
    {
      page_id: quartzBoth.page_id,
      action: "add",
      node_id: readFractures.blocks[0]?.nodes?.[0],
      selected_text: "clean fractures",
      revision: readFractures.revision,
      body: "Confirmed the ridge measurements and closed this thread.",
      nonce: nonce(),
    },
    "editor",
  );
  await mcp(
    "manage_page_comment",
    {
      page_id: quartzBoth.page_id,
      action: "resolve",
      thread_id: resolvedAdd.result.thread_id,
      nonce: nonce(),
    },
    "editor",
  );
  await mcp(
    "manage_page_comment",
    {
      page_id: quartzBoth.page_id,
      action: "add",
      node_id: quartzNodeId,
      body: "General follow-up note without a selected passage.",
      nonce: nonce(),
    },
    "editor",
  );

  // Wait until full-text search indexes both "Quartz notes" and "Klondike sweep log"
  // so both browser search assertions are deterministic.
  await expect
    .poll(
      async () => {
        const [quartzRes, klondikeRes] = await Promise.all([
          mcp("search_pages", { query: "quartz" }),
          mcp("search_pages", { query: "klondike" }),
        ]);
        return (
          (quartzRes.results ?? []).some(
            (hit: { page_id: string }) => hit.page_id === quartzBoth.page_id,
          ) &&
          (klondikeRes.results ?? []).some(
            (hit: { page_id: string }) => hit.page_id === tinkerPage.page_id,
          )
        );
      },
      { timeout: 20_000, intervals: [250, 500, 1000] },
    )
    .toBe(true);
  complete("Seeded 7 Projects, Pages, Trash item, and 3 Inbox threads");

  // Sign in as owner in dark mode at 1280x800.
  const page = await signInLocal(browser, origin, "dev@localhost", {
    viewport: { width: 1280, height: 800 },
    contextOptions: { colorScheme: "dark" },
    initScripts: [keepListView],
    onPage: (p) => openPages.push(p),
    onError: (err) => report.errors.push(`owner: ${err.message}`),
  });
  await expect(page.locator("html")).toHaveClass(/dark/);
  // Sign-in lands on Home (/). The list and its controls are the full list's,
  // at /pages.
  await page.goto(`${origin}/pages`);
  await expect(page.locator(".pages-trigger")).toHaveCount(0);
  await expect(page.locator(".index-nav")).toHaveCount(0);
  await expect(page.locator(".index-row-action")).toHaveCount(0);
  await expect(page.locator(".library-fold-button")).toHaveCount(0);

  // 1. All Pages' head: Home and the name with its count. The header's New
  //    menu makes the Page. No tab row and no Project bar.
  const listMain = page.locator("main.page-library");
  const listHead = page.locator(".library-list-heading");
  await expect(listMain.locator("a.index-back-link")).toHaveAttribute("href", "/");
  await expect(listHead.getByRole("heading", { level: 1 })).toContainText("All Pages");
  await expect(listHead.locator(".library-list-note")).toContainText(/^\d+ Pages$/);
  for (const gone of [".library-tab", ".project-chit", ".library-workspace-bar"])
    await expect(page.locator(gone)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Projects" })).toHaveCount(0);

  const newMenu = page.locator("header details.header-new > summary");
  const newItems = page.locator("header details.header-new .menu-popover button");
  await expect(newMenu).toBeVisible();
  await expect(listMain.getByRole("button", { name: "New Page", exact: true })).toHaveCount(0);
  const initialHeadBox = await listHead.boundingBox();
  assert.ok(initialHeadBox, "the list head should be visible");

  // Right-edge alignment: Last activity header aligns with the right edge of ListHeader.
  const lastActivityCol = page.locator(".index-column-updated");
  await expect(lastActivityCol).toBeVisible();
  await expect(page.locator(".index-display")).toBeVisible();
  const lastActivityBox = await lastActivityCol.boundingBox();
  assert.ok(lastActivityBox);
  assert.ok(
    Math.abs(
      lastActivityBox.x + lastActivityBox.width - (initialHeadBox.x + initialHeadBox.width),
    ) <= 12,
    "Last activity column aligns flush with ListHeader right edge",
  );

  // Active segmented-button hover guard: hovering active By date & List view keeps fill.
  const byDateBtn = page
    .getByRole("group", { name: "Group by" })
    .getByRole("button", { name: "By date", exact: true });
  await expect(byDateBtn).toHaveAttribute("aria-pressed", "true");
  await byDateBtn.hover();
  const byDateHoverBg = await byDateBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.notEqual(
    byDateHoverBg,
    "rgba(0, 0, 0, 0)",
    "active By date pill must not disappear on hover",
  );
  const listViewBtn = page.getByRole("button", { name: "List view", exact: true });
  await expect(listViewBtn).toHaveAttribute("aria-pressed", "true");
  await listViewBtn.hover();
  const listHoverBg = await listViewBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.notEqual(
    listHoverBg,
    "rgba(0, 0, 0, 0)",
    "active List view pill must not disappear on hover",
  );
  complete("All Pages head, right alignment, and active hover fills hold");

  // 2. A Project's listing is headed by the Project's name, with the way to
  //    its own content under it.
  await page.goto(`${origin}/?project=${encodeURIComponent(tinkerProject.project_id)}`);
  await expect(listHead.getByRole("heading", { level: 1 })).toContainText(
    "Tinker and Inkling Experiments",
  );
  await expect(listMain.locator("a.index-back-link")).toHaveAttribute("href", "/");
  await expect(page.getByRole("link", { name: "Klondike sweep log", exact: true })).toBeVisible();

  // A plain head: no box around it, and the description at most three lines.
  const banner = page.locator(".library-project-banner");
  await expect(banner).toBeVisible();
  const plain = await banner.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.borderTopWidth, style.backgroundColor];
  });
  assert.deepEqual(plain, ["0px", "rgba(0, 0, 0, 0)"], "the Project's head is not a box");
  const description = banner.locator(".library-project-banner-desc");
  const lines = await description.evaluate(
    (element) => element.clientHeight / parseFloat(getComputedStyle(element).lineHeight),
  );
  assert.ok(lines <= 3.2, `the description shows ${lines} lines`);
  await expect(banner.locator("button.library-project-about")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(banner.locator("a.library-project-edit")).toHaveAttribute(
    "href",
    `/project/${tinkerProject.project_id}`,
  );
  for (const gone of ["Add Page", "Open Project", "Clear Project filter"])
    await expect(banner.getByRole("button", { name: gone })).toHaveCount(0);
  await page.screenshot({ path: `${output}/dashboard-project-banner-1280-dark.png` });

  // The header's New menu makes a Page in that Project, and says so.
  await newMenu.click();
  await expect(newItems.first()).toContainText("Page in ");
  await newItems.first().click();
  await expect(page.getByLabel("Page title")).toBeVisible({ timeout: 30_000 });
  const createdInProjectId = pageIdOf(page.url());
  const projectPages = await mcp("list_pages", {
    access: "owned",
    project_id: tinkerProject.project_id,
  });
  assert.ok(
    (projectPages.pages ?? []).some((p: { page_id: string }) => p.page_id === createdInProjectId),
    "New Page in a Project's listing made the Page inside that Project",
  );
  await page.goto(`${origin}/?project=${encodeURIComponent(tinkerProject.project_id)}`);
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await listMain.locator("a.index-back-link").click();
  await expect(page).toHaveURL(`${origin}/`);
  await expect(banner).toHaveCount(0);
  await page.goto(`${origin}/pages`);
  await expect(listHead.getByRole("heading", { level: 1 })).toContainText("All Pages");
  complete("A Project's listing has a plain head, and New creates inside the Project");

  // 3. Header Omni Search (`/`), Matching Projects list, and In the text vs In titles dedup.
  await page.keyboard.press("/");
  const headerSearch = page.getByRole("searchbox", { name: "Search Pages" });
  await expect(headerSearch).toBeFocused();
  await headerSearch.fill("quartz");
  await expect(page.locator(".library-matching-projects")).toBeVisible();
  await expect(
    page
      .locator(".library-matching-projects")
      .getByRole("link", { name: "Quartz Field Guide", exact: true }),
  ).toBeVisible();
  // A matching Project leads to the same listing as a Home cover.
  await expect(
    page
      .locator(".library-matching-projects")
      .getByRole("link", { name: "Quartz Field Guide", exact: true }),
  ).toHaveAttribute("href", `/?project=${quartzProject.project_id}`);
  await expect(page.getByRole("button", { name: /^Filter Pages in/ })).toHaveCount(0);
  await expect(listHead.getByRole("heading", { level: 1 })).toContainText("Search results");
  await expect(
    page.locator(".library-text").getByRole("link", { name: "Quartz notes", exact: true }),
  ).toBeVisible();
  const titlesSection = page.locator("section", {
    has: page.getByRole("heading", { name: "In titles", exact: true }),
  });
  await expect(titlesSection).toBeVisible();
  await expect(
    titlesSection.getByRole("link", { name: "Quartz index", exact: true }),
  ).toBeVisible();
  await expect(titlesSection.getByRole("link", { name: "Quartz notes", exact: true })).toHaveCount(
    0,
  );
  await page.screenshot({ path: `${output}/dashboard-search-1280-dark.png` });

  // Split-window layout (860px): the header keeps New, controls stack cleanly,
  // and the header search bar does not balloon past 44px when filled with text.
  await page.setViewportSize({ width: 860, height: 800 });
  const splitSearchBox = await page.locator(".header-search .library-search").boundingBox();
  assert.ok(
    splitSearchBox && splitSearchBox.height <= 44,
    `filled header search bar stayed compact at 860px (got ${splitSearchBox?.height}px)`,
  );
  await expect(newMenu).toBeVisible();
  await page.screenshot({ path: `${output}/dashboard-search-860-dark.png` });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator(".library-matching-project-link").click();
  await expect(page).toHaveURL(`${origin}/?project=${quartzProject.project_id}`);
  await expect(banner).toContainText("Quartz Field Guide");
  await page.goBack();
  await expect(headerSearch).toHaveValue("quartz");
  complete("Header search deduplicates hits, opens Project listings and holds at 860px split");

  // 4. Trash shares the exact 1200px column, opens with no stale search, and
  //    typing in header search from Trash returns directly to the library with
  //    the query. A list reaches Trash through Home.
  const libraryMainBox = await page.locator("main.page-library").boundingBox();
  await listMain.locator("a.index-back-link").click();
  await expect(page).toHaveURL(`${origin}/`);
  await page
    .getByRole("navigation", { name: "Lists" })
    .getByRole("link", { name: "Trash", exact: true })
    .click();
  await expect(page).toHaveURL(`${origin}/trash`);
  await expect(page.locator("main.trash-view")).toBeVisible();
  await expect(page.locator("main.trash-view a.index-back-link")).toHaveAttribute("href", "/");
  await expect(page.locator("main.trash-view").getByRole("heading", { level: 1 })).toContainText(
    "Trash",
  );
  await expect(headerSearch).toHaveValue("");
  const trashMainBox = await page.locator("main.trash-view").boundingBox();
  assert.ok(libraryMainBox && trashMainBox);
  assert.ok(
    Math.abs(libraryMainBox.x - trashMainBox.x) <= 1 &&
      Math.abs(libraryMainBox.width - trashMainBox.width) <= 1,
    `Trash shifted horizontally vs library (${libraryMainBox.x}/${libraryMainBox.width} vs ${trashMainBox.x}/${trashMainBox.width})`,
  );
  await headerSearch.fill("klondike");
  await expect(page.locator("main.trash-view")).toHaveCount(0);
  await expect(headerSearch).toHaveValue("klondike");
  await expect(page.getByRole("link", { name: "Klondike sweep log", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  complete("Trash keeps zero horizontal shift, clears stale search, and search returns home");

  // 5. Redesigned Inbox invariants (dark mode desktop + 390px phone).
  const inboxLink = page.locator("header a.library-inbox");
  await expect(inboxLink).toBeVisible();
  await inboxLink.click();
  await expect(page).toHaveURL(`${origin}/inbox`);
  await expect(inboxLink).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".pages-trigger")).toHaveCount(0);
  await expect(page.locator("main .index-back-link")).toHaveAttribute("href", "/");

  // All three unread threads quote either a selected passage or the whole node.
  await page.getByRole("tab", { name: /^Unread/ }).click();
  await expect(page.locator(".inbox-row")).toHaveCount(3);
  const inboxChecks = await page.evaluate(() => {
    const resolvedRow = document.querySelector(".inbox-row.resolved");
    const resolvedPill = document.querySelector(".inbox-row .thread-state-resolved");
    const avatars = [...document.querySelectorAll(".inbox-row-avatar")].map((el) =>
      Math.round(el.getBoundingClientRect().x),
    );
    const metaCounts = [...document.querySelectorAll(".inbox-row")].map(
      (row) => row.querySelectorAll(".thread-row-meta").length,
    );
    return {
      resolvedBg: resolvedRow ? getComputedStyle(resolvedRow).backgroundColor : null,
      resolvedBeforeDisplay: resolvedPill
        ? getComputedStyle(resolvedPill, "::before").display
        : null,
      avatars,
      metaCounts,
    };
  });
  assert.equal(
    inboxChecks.resolvedBg,
    "rgba(0, 0, 0, 0)",
    `resolved Inbox row must stay transparent in dark mode, got ${inboxChecks.resolvedBg}`,
  );
  assert.equal(
    inboxChecks.resolvedBeforeDisplay,
    "none",
    "Resolved pill must suppress inherited ::before dot",
  );
  assert.equal(
    new Set(inboxChecks.avatars).size,
    1,
    `every Inbox avatar must share one vertical axis: ${JSON.stringify(inboxChecks.avatars)}`,
  );
  assert.deepEqual(inboxChecks.metaCounts, [1, 1, 1]);
  await expect(
    page
      .locator(".inbox-row")
      .filter({ hasText: "General follow-up note" })
      .locator(".thread-row-chip-selection"),
  ).toHaveText("Quartz samples collected along the ridge showed clean fractures.");
  await page.screenshot({ path: `${output}/inbox-1280-dark.png` });
  complete(
    "Inbox dark mode keeps transparent resolved rows, aligned avatars, and single check pill",
  );

  // 6. Phone viewport (390x844): Inbox and a Project's listing read with no overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    "no sideways overflow on /inbox at 390px",
  );
  await page.screenshot({ path: `${output}/inbox-390-dark.png` });

  await page.goto(`${origin}/?project=${encodeURIComponent(tinkerProject.project_id)}`);
  await expect(banner).toBeVisible({ timeout: 30_000 });
  for (const control of ["button.library-project-about", "a.library-project-edit"]) {
    const box = await banner.locator(control).boundingBox();
    assert.ok(box && box.height >= 44, `${control} is a 44px touch target`);
  }
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    "no sideways overflow on a Project's listing at 390px",
  );
  await page.screenshot({ path: `${output}/dashboard-project-banner-390-dark.png` });
  complete("390px phone Inbox and a Project's listing read with zero sideways scroll");

  assert.deepEqual(report.errors, [], `unexpected pageerrors: ${report.errors.join("; ")}`);
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
} catch (error) {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  report.failure = message;
  report.errors.push(message);
  for (const [index, p] of openPages.entries()) {
    await p.screenshot({ path: `${output}/failure-${index}.png` }).catch(() => {});
  }
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2)).catch(
    () => {},
  );
  throw error;
} finally {
  await browser.close();
}
