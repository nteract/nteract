// Home (`/`) E2E. Seeds Projects, Pages in and out of them, and one Project
// another person shares, then checks in a real browser:
//   1. Home is one list of every Project and every loose Page, last active
//      first under date headings, with Sort and Grid/List and no grouping.
//      A Project is its cover in the grid and a row with its folder, its
//      Page count and how many changed today in the list.
//   2. A Project's entry opens its listing: the way back to Home, the
//      Project's name and count, its description, its own content folded
//      open in place, the link to that content as a document, and a header
//      search that stays inside the Project.
//   3. /pages still lists every Page with its controls, and Home returns.
//   4. A search at Home shows the list, and clearing it restores Home.
//   5. An account with nothing sees the empty state, not an empty list.
//   6. Nothing overflows sideways at 390px, and rows and controls there are
//      44px touch targets.
//   7. An account with Pages and no Projects gets its loose Pages as the
//      list, counted beside Home's name.
//   8. The Loose Pages view (`project=none`) keeps its own head, Sort and a
//      grid of Page cards, with none, one and many Pages.
//   9. /projects shows every Project as a cover, last active first, for an
//      account with none, one and many. A cover leads to the listing.
//  10. An account whose newest 50 Pages are all in one Project, near its Page
//      limit: true counts, the loose Pages counted though none has loaded,
//      and Load more. Usage is in the account menu with a dot on the avatar,
//      and a banner shows only at the limit.
// It captures each state in light and dark at 1280px and 390px.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import {
  createMcpClient,
  createSharer,
  createStepLogger,
  launchSmokeBrowser,
  signIn,
  smokeEnv,
} from "./smoke-harness.ts";

interface HomeReport {
  completed: string[];
  errors: string[];
  cleaned: boolean;
  failure: string | null;
}

const { origin, output, keys } = await smokeEnv({
  defaultOutput: "/tmp/pages-home-e2e",
  requireKeys: true,
  keyHint: "Run through local-sharing-e2e.mjs --home for fixture API keys",
});
const report: HomeReport = { completed: [], errors: [], cleaned: false, failure: null };
const complete = createStepLogger("Home E2E", report);

const callMcp = createMcpClient({ origin, keys, driver: "Home E2E agent" });
async function mcp(operation: string, args: Record<string, unknown>, who = "owner"): Promise<any> {
  const { isError, body } = await callMcp(who, operation, args);
  assert.notEqual(isError, true, `${who} ${operation}: ${JSON.stringify(body)}`);
  return body;
}
const nonce = () => crypto.randomUUID();

// Card content of a few shapes, so the previews differ.
const BODIES = [
  "## Readings\n\n| Station | High | Low |\n|:--|--:|--:|\n| North pier | 4.2 | 0.6 |\n| Ferry slip | 3.9 | 0.8 |\n| Mill race | 4.4 | 0.5 |",
  "# What we fired\n\nCone 6 glaze tests, two shelves. **Celadon** ran thin on the rims.\n\n- Shelf one: bowls\n- Shelf two: test tiles\n- Refire the tall vase",
  "```mermaid\nflowchart LR\n  Intake --> Sort --> Shelve\n  Sort --> Mend\n```\n\nThe mending queue is the slow step.",
  "### Open questions\n\n- [x] Who holds the key\n- [ ] Which door stays locked\n- [ ] When the lamps go on\n\n> Ask at the next meeting.",
  "```python\nrows = log.groupby('week').agg(total=('count', 'sum'))\nrows.tail(4)\n```\n\nFour weeks is enough to see the dip.",
  "A short note with one paragraph and nothing else. It says where the spare parts are kept and who to ask for them.",
];

// One word in each body to change. A card is written when a Page's content
// changes, not when the Page is created.
const EDITS = [
  ["North pier", "North quay"],
  ["thin", "thick"],
  ["slow", "slowest"],
  ["next", "coming"],
  ["Four", "Five"],
  ["spare", "extra"],
] as const;

const PROJECTS = [
  ["Tide Tables", ["Harbour readings", "Spring tide notes", "Gauge repair log"]],
  ["Kiln Log", ["Glaze tests", "Firing schedule"]],
  ["Lending Library", ["Mending queue", "Shelf map", "Overdue notices", "Donation intake"]],
  ["Orchard Survey", ["Row counts"]],
  ["Bell Tower", ["Rope lengths", "Ringing order"]],
  ["Weather Station", ["Anemometer swap", "Rain gauge totals"]],
  ["Allotment Rota", ["Watering turns"]],
  ["Print Shop", ["Type cases", "Paper stock"]],
  ["Empty Shelf", []],
  ["Ferry Timetable", ["Winter sailings"]],
] as const;
const LOOSE = [
  "Scratch list",
  "Borrowed tools",
  "Meeting notes, a long title that runs past the end of a single line on a card",
  "Seed order",
  "Lamp oil",
  "Fence posts",
];

// The sparse account's Pages: 14 at first, 20 more beside its two Projects.
const SPARSE = ["Shed", "Pier", "Barn", "Mill", "Dock", "Yard"].flatMap((place) =>
  ["inventory", "repairs", "rota", "keys", "ledger", "signage"].map((what) => `${place} ${what}`),
);
const SPARSE_FIRST = 14;
const SPARSE_MORE = 20;
const SPARSE_PROJECTS = [
  ["Harvest Supper", ["Table plan", "Shopping list"]],
  ["Footpath Survey", ["Stile repairs", "Waymark count"]],
] as const;
// More Pages in one Project than Home's listing loads.
const LONG_PROJECT = "Parish Records";
const LONG_PAGES = 51;
/** The header's New menu and its choices (Page, Project). */
const NEW_MENU = "header details.header-new > summary";
const NEW_ITEMS = "header details.header-new .menu-popover button";
const LOOSE_LIST = "/pages?show=owned&project=none";

// Pages that open with a picture: a loose Page, the only Page of a Project,
// and the newest Page of a Project with two.
const PICTURE_FIRST = ["Lamp oil", "Row counts", "Firing schedule"];
// Pages whose card image the owner's tab draws: those, and two that open
// with text and the only Page of a Project that opens with text. Every other Page keeps its JSON card or has none.
const CAPTURED = [...PICTURE_FIRST, "Fence posts", "Glaze tests", "Winter sailings"];

/** A 960x540 PNG of diagonal colour bands. */
function picture(): Buffer {
  const width = 960;
  const height = 540;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      const band = Math.floor((x + y) / 120) % 4;
      const at = row + 1 + x * 3;
      raw[at] = [214, 86, 232, 52][band];
      raw[at + 1] = [92, 148, 178, 96][band];
      raw[at + 2] = [64, 170, 72, 140][band];
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0);
    body.copy(framed, 4);
    framed.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const browser = await launchSmokeBrowser({ isolateNetwork: true });
const openPages: Page[] = [];

async function capture(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${output}/${name}.png`, fullPage: true });
}
const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

try {
  let body = 0;
  // `edit` gives the Page a card. A Page without one shows the muted icon.
  const captured = new Map<string, string>();
  const create = async (title: string, projectId: string | null, who = "owner", edit = true) => {
    const made = await createPage(title, projectId, who, edit);
    if (CAPTURED.includes(title)) captured.set(title, made.page_id);
    if (!PICTURE_FIRST.includes(title)) return made;
    const uploaded = await fetch(`${origin}/api/pages/${made.page_id}/assets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keys.owner}`, "Content-Type": "image/png" },
      body: new Uint8Array(picture()),
    });
    assert.ok([200, 201].includes(uploaded.status), await uploaded.clone().text());
    const read = await mcp("read_page", { page_id: made.page_id, comments: "none" }, who);
    await mcp(
      "edit_page",
      {
        page_id: made.page_id,
        revision: read.revision,
        nonce: nonce(),
        operations: [
          {
            op: "insert_image",
            asset_id: (await uploaded.json()).asset_id,
            alt: "Colour bands",
            after_node_id: null,
          },
        ],
      },
      who,
    );
    return made;
  };
  const createPage = async (
    title: string,
    projectId: string | null,
    who = "owner",
    edit = true,
  ) => {
    const index = body++ % BODIES.length;
    const created = await mcp(
      "create_page",
      {
        title,
        ...(projectId && { project_id: projectId }),
        markdown: BODIES[index],
        nonce: nonce(),
      },
      who,
    );
    if (!edit) return created;
    const [from, to] = EDITS[index];
    const read = await mcp(
      "read_page",
      { page_id: created.page_id, search: [from], context_nodes: 0, comments: "none" },
      who,
    );
    await mcp(
      "edit_page",
      {
        page_id: created.page_id,
        revision: read.revision,
        nonce: nonce(),
        operations: [
          {
            op: "replace_match",
            node_id: read.blocks[0].nodes[0],
            match_text: from,
            replacement: to,
          },
        ],
      },
      who,
    );
    return created;
  };
  for (const [title, pages] of PROJECTS) {
    const project = await mcp("manage_project", {
      action: "create",
      title,
      description: `${title} working notes.`,
      nonce: nonce(),
    });
    for (const page of pages) await create(page, project.project_id);
  }
  for (const title of LOOSE) await create(title, null);

  // A Project that another person owns and shares.
  const shared = await mcp(
    "manage_project",
    { action: "create", title: "Choir Parts", description: "Shared scores.", nonce: nonce() },
    "editor",
  );
  await create("Alto line", shared.project_id, "editor");
  const share = createSharer(browser, origin, "alice@localhost");
  const access = await share("get_project_access", { project_id: shared.project_id });
  await share("manage_project_access", {
    project_id: shared.project_id,
    action: "invite",
    email: "dev@localhost",
    role: "editor",
    expected_revision: access.revision,
    nonce: nonce(),
  });
  complete(`Seeded ${PROJECTS.length + 1} Projects, their Pages and ${LOOSE.length} loose Pages`);

  const open = (email: string, colorScheme: "light" | "dark", width: number) =>
    signIn(browser, origin, email, {
      viewport: { width, height: width < 600 ? 844 : 900 },
      contextOptions: { colorScheme },
      onPage: (p) => openPages.push(p),
      onError: (error) => report.errors.push(`${email}: ${error.message}`),
    });

  /**
   * /projects in `view`: `count` covers under the Home link, the heading and
   * New Project, with nothing cut sideways. Captures it as `name`.
   */
  const projectsScreen = async (view: Page, name: string, count: number, first?: string) => {
    if (new URL(view.url()).pathname !== "/projects") await view.goto(`${origin}/projects`);
    const main = view.locator("main.projects-view");
    await expect(main.getByRole("link", { name: "Home", exact: true })).toBeVisible();
    const expectedHeading =
      count > 0 ? `Projects ${count} ${count === 1 ? "Project" : "Projects"}` : "Projects";
    await expect(main.getByRole("heading", { name: expectedHeading, exact: true })).toBeVisible();
    await expect(main.getByRole("button", { name: "New Project", exact: true })).toBeVisible();
    await expect(main.locator(".home-projects > li")).toHaveCount(count);
    if (count === 0) await expect(main).toContainText("No Projects yet");
    if (first) await expect(main.locator(".home-projects > li").first()).toContainText(first);
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow on /projects (${name})`);
    await capture(view, name);
  };

  /**
   * Home's previews in `view`, in the grid:
   * - A loose Page's card draws its capture for the color scheme.
   * - A cover sheet whose Page opens with a picture starts at the picture.
   * - A Project with one Page: its sheet is level, centred and wider, and
   *   shows its capture's whole width.
   * A Page that opens with text keeps the capture as it is.
   */
  const pictureChecks = async (view: Page, scheme: "light" | "dark") => {
    const main = view.locator("main.library-home");
    for (const title of ["Lamp oil", "Fence posts"])
      await expect(
        main
          .locator(".index-card", { hasText: title })
          .locator(`img.page-card-image[data-theme="${scheme}"]`),
      ).toBeVisible({ timeout: 30_000 });

    const single = main.locator(".home-project", { hasText: "Orchard Survey" });
    await expect(single.locator(".home-cover-page")).toHaveCount(1);
    const sheetImage = single.locator(`[data-leads="image"] img[data-theme="${scheme}"]`);
    await expect(sheetImage).toBeVisible({ timeout: 30_000 });
    // One sheet is level, centred, and 60 to 70 percent of the cover.
    const sheetOf = (project: typeof single) =>
      project.locator(".home-cover-page").evaluate((element: HTMLElement, theme) => {
        const image = element.querySelector<HTMLElement>(`img[data-theme="${theme}"]`);
        return {
          left: element.offsetLeft,
          width: element.offsetWidth,
          cover: (element.parentElement as HTMLElement).clientWidth,
          transform: getComputedStyle(element).transform,
          image: image && {
            left: image.offsetLeft,
            top: image.offsetTop,
            width: image.offsetWidth,
          },
        };
      }, scheme);
    const level = (sheet: Awaited<ReturnType<typeof sheetOf>>, name: string) => {
      assert.equal(sheet.transform, "none", `${name}: one sheet is level (${scheme})`);
      const middle = sheet.left + sheet.width / 2;
      assert.ok(
        Math.abs(middle - sheet.cover / 2) <= 1,
        `${name}: one sheet is centred, ${middle} of ${sheet.cover} (${scheme})`,
      );
      const share = sheet.width / sheet.cover;
      assert.ok(share >= 0.6 && share <= 0.7, `${name}: sheet is ${share} of its cover`);
    };
    const pictured = await sheetOf(single);
    level(pictured, "picture-first");
    assert.ok(pictured.image);
    // The capture's content starts 22px down and 30px in, at 640px wide. The
    // picture starts at the sheet's top edge and within 4px of each side.
    const ratio = pictured.image.width / 640;
    const band = pictured.image.top + 22 * ratio;
    const side = pictured.image.left + 30 * ratio;
    assert.ok(Math.abs(band) <= 1.5, `no band above a sheet's picture: ${band}px (${scheme})`);
    assert.ok(side >= 0 && side <= 4, `a sheet's picture fills its width: ${side}px (${scheme})`);

    // A text-first sheet draws the whole width of its capture.
    const worded = main.locator(".home-project", { hasText: "Ferry Timetable" });
    await expect(worded.locator(`img[data-theme="${scheme}"]`)).toBeVisible({ timeout: 30_000 });
    await expect(worded.locator('[data-leads="image"]')).toHaveCount(0);
    const plain = await sheetOf(worded);
    level(plain, "text-first");
    assert.ok(plain.image);
    assert.equal(plain.image.left, 0, `a text sheet is not cut at its start (${scheme})`);
    assert.ok(
      Math.abs(plain.image.width - plain.width) <= 1,
      `a text sheet is not cut at its end: ${plain.image.width} of ${plain.width} (${scheme})`,
    );
    // A pair of sheets stays tilted.
    const pair = main
      .locator(".home-project", { hasText: "Print Shop" })
      .locator(".home-cover-page");
    await expect(pair).toHaveCount(2);
    assert.notEqual(
      await pair.first().evaluate((element) => getComputedStyle(element).transform),
      "none",
    );
  };

  /**
   * The Loose Pages view in `view`: its own head (Home, the name with the
   * count), Sort, and `count` Page cards in a grid. The header's New menu
   * makes the Page, so the head has no button for it. No
   * grouping, display toggle, Project banner or rows.
   */
  const looseScreen = async (view: Page, name: string, count: number) => {
    if (!view.url().endsWith(LOOSE_LIST)) await view.goto(`${origin}${LOOSE_LIST}`);
    const main = view.locator("main.library-view");
    await expect(main.getByRole("link", { name: "Home", exact: true })).toBeVisible();
    const heading = main.getByRole("heading", { level: 1 });
    await expect(heading).toContainText("Loose Pages");
    if (count > 0)
      await expect(heading).toContainText(`${count} ${count === 1 ? "Page" : "Pages"}`);
    else await expect(main).toContainText("No Loose Pages");
    await expect(main.getByRole("button", { name: "New Page", exact: true })).toHaveCount(0);
    await expect(view.locator(NEW_MENU)).toBeVisible();
    await expect(main.locator(".index-card-link")).toHaveCount(count);
    await expect(main.locator(".index-card-link .index-time")).toHaveCount(count);
    await expect(main.getByRole("group", { name: "Sort" }).getByRole("button")).toHaveCount(2);
    for (const gone of [
      ".library-tab",
      ".project-filter-bar",
      '[aria-label="Group by"]',
      ".library-project-banner",
      ".index-row-link",
      ".library-group-heading",
    ])
      await expect(main.locator(gone)).toHaveCount(0);
    for (const label of ["Grid", "List"])
      await expect(main.getByRole("button", { name: label, exact: true })).toHaveCount(0);
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow on Loose Pages (${name})`);
    await capture(view, name);
  };

  const page = await open("dev@localhost", "light", 1280);
  // The owner's tab draws a Page's card image once the Page has been open and
  // quiet for a few seconds.
  for (const [title, pageId] of captured) {
    await page.goto(`${origin}/p/${pageId}`);
    await expect
      .poll(
        () =>
          page.evaluate(
            async (id) => (await (await fetch(`/api/pages/${id}/card-image`)).json()).card_hash,
            pageId,
          ),
        { timeout: 60_000, intervals: [500], message: `${title} has a card image` },
      )
      .toMatch(/^[0-9a-f]{64}$/);
  }
  await page.goto(`${origin}/`);
  complete("The owner's tab drew card images for three picture-first and three text-first Pages");
  const home = page.locator("main.library-home");
  const projectCount = PROJECTS.length + 1;
  const entries = home.locator(".home .home-project, .home .index-card");
  await expect(home.getByRole("heading", { level: 1 })).toHaveText(
    `Home ${projectCount} Projects · ${LOOSE.length} Loose Pages`,
  );
  // Every Project and every loose Page, and no Page that is in a Project.
  await expect(home.locator(".home .home-project")).toHaveCount(projectCount);
  await expect(home.locator(".home .index-card")).toHaveCount(LOOSE.length);
  await expect(home.locator(".home")).not.toContainText("Spring tide notes");
  await expect(home.locator(".home")).not.toContainText("Alto line");
  await expect(home.getByRole("heading", { level: 2, name: "Today" })).toBeVisible();
  // The Project that changed last leads.
  await expect(entries.first()).toContainText("Choir Parts");
  await expect(entries.first()).toContainText("Shared with you");
  await expect(
    home.locator(".home-project", { hasText: "Tide Tables" }).locator(".home-meta"),
  ).toHaveText("3 Pages · 3 updated today");
  await expect(home.getByRole("group", { name: "Sort" }).getByRole("button")).toHaveCount(2);
  await expect(home.getByRole("button", { name: "Grid view", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  for (const name of ["By date", "By Project"])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  // The header has the dashboard's three links at desktop width, Home marked
  // as the current one, and one New menu; no tab row.
  const lists = page.locator("header").getByRole("navigation", { name: "Lists" });
  for (const [name, href] of [
    ["Home", "/"],
    ["Shared with you", "/?show=shared"],
    ["Trash", "/trash"],
  ])
    await expect(lists.getByRole("link", { name, exact: true })).toHaveAttribute("href", href);
  await expect(lists.locator('a[aria-current="page"]')).toHaveText("Home");
  await page.locator(NEW_MENU).click();
  await expect(page.locator(`${NEW_ITEMS}`)).toHaveText(["Page", "Project"]);
  await page.keyboard.press("Escape");
  await expect(page.locator(`${NEW_ITEMS}`).first()).toBeHidden();
  for (const name of ["New Page", "New Project"])
    await expect(home.getByRole("button", { name, exact: true })).toHaveCount(0);
  await expect(page.locator(".library-tab")).toHaveCount(0);
  // Let the card previews land before the capture.
  await expect(home.locator(".home .page-card-preview").first()).toBeVisible({ timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  await pictureChecks(page, "light");
  await capture(page, "home-1280-light");

  // With both network answers held, Home can already place the owned
  // Projects and loose Pages together. A shared title waits for access.
  let resume!: () => void;
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route("**/api/tools", async (route) => {
    if (["list_projects", "list_pages"].includes(route.request().postDataJSON()?.operation))
      await held;
    await route.continue();
  });
  try {
    await page.reload();
    await expect(home.locator(".home .home-project")).toHaveCount(PROJECTS.length);
    await expect(home.locator(".home .index-card")).toHaveCount(LOOSE.length);
    await expect(home.getByRole("heading", { level: 1 })).toHaveText(
      `Home ${PROJECTS.length} Projects · ${LOOSE.length} Loose Pages`,
    );
    await expect(home).not.toContainText("Choir Parts");
    const link = home.locator(".home-project-link").first();
    const href = await link.getAttribute("href");
    await link.hover();
    await page.mouse.down();
    const refreshed = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/tools") &&
        response.request().postDataJSON()?.operation === "list_projects",
    );
    resume();
    await (await refreshed).finished();
    await expect(home.locator(".home")).toHaveAttribute("aria-busy", "false");
    await expect(link).toHaveAttribute("href", href!);
    await page.mouse.up();
    await expect(page).toHaveURL(new URL(href!, origin).href);
  } finally {
    resume();
    await page.unroute("**/api/tools");
  }
  await page.goto(origin);
  await expect(entries.first()).toContainText("Choir Parts");
  complete("Reload restores owned Projects and a fresh shared Project cannot steal a press");

  // The same entries as rows.
  await home.getByRole("button", { name: "List view", exact: true }).click();
  const rows = home.locator(".home li.index-row");
  await expect(rows).toHaveCount(projectCount + LOOSE.length);
  await expect(home.locator(".home .index-grid")).toHaveCount(0);
  const tide = rows.filter({ hasText: "Tide Tables" });
  await expect(tide.locator("svg.home-project-icon")).toBeVisible();
  await expect(tide.locator(".index-row-detail")).toHaveText("3 Pages · 3 updated today");
  await expect(tide.getByRole("link")).toHaveAttribute("href", /^\/\?project=prj_/);
  await capture(page, "home-list-1280-light");
  // Title sorts the one list, Projects among the Pages, with no headings.
  await home.getByRole("button", { name: "Title", exact: true }).click();
  await expect(home.locator(".home h2")).toHaveCount(0);
  await expect(rows.first()).toContainText("Allotment Rota");
  await home.getByRole("button", { name: "Last activity", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/`);
  complete("Home is one list of Projects and loose Pages, as a grid and as rows");

  // The host omits per-Page roles on this listing. The Project grant is
  // still known and the global search must not send an owner-only filter.
  await rows.filter({ hasText: "Choir Parts" }).getByRole("link").click();
  await expect(page.locator(".library-project-banner h1")).toContainText("Project editor");
  await expect(page.locator("main .index-row-link")).toHaveText("Alto line");
  await expect(page.getByRole("searchbox")).toHaveAccessibleName("Search Pages");
  await page.getByRole("button", { name: "Read more about Choir Parts" }).click();
  await expect(page.locator(".library-project-doc")).toContainText("Guidance");
  await page.getByRole("searchbox").fill("gauge");
  await expect(page.locator("main")).toContainText("Gauge repair log");
  await expect(page).toHaveURL(`${origin}/?q=gauge`);
  await page.goBack();
  await expect(page).toHaveURL(`${origin}/?project=${shared.project_id}`);
  await expect(page.locator("main .index-row-link")).toHaveText("Alto line");
  await lists.getByRole("link", { name: "Home" }).click();
  await expect(page).toHaveURL(`${origin}/`);
  complete("A shared Project shows the Project role, a readable intro and global search");

  // A Project is a folder: its entry opens its listing.
  await tide.getByRole("link").click();
  await expect(page).toHaveURL(/\/\?project=prj_/);
  const listing = page.locator("main.library-view");
  await expect(listing.getByRole("heading", { level: 1 })).toHaveText("Tide Tables 3 Pages");
  await expect(listing.locator(".library-project-banner-desc")).toHaveText(
    "Tide Tables working notes.",
  );
  await expect(listing.getByRole("link", { name: "Edit Tide Tables" })).toHaveAttribute(
    "href",
    /^\/project\/prj_/,
  );
  // Read more folds the Project's own content open in place, and back.
  const listingUrl = page.url();
  await listing.getByRole("button", { name: "Read more about Tide Tables" }).click();
  const fold = listing.getByRole("button", { name: "Show less", exact: true });
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await expect(listing.locator(".library-project-doc")).toBeVisible();
  await expect(listing.locator(".library-project-doc [data-slot='skeleton']")).toHaveCount(0);
  await expect(listing.locator(".library-project-doc")).not.toContainText(
    /didn’t load|isn’t available/,
  );
  await expect(page).toHaveURL(listingUrl);
  await fold.click();
  await expect(listing.locator(".library-project-doc")).toBeHidden();
  await expect(listing.locator(".index-row-link")).toHaveCount(3);
  await expect(listing.getByRole("group", { name: "Sort" })).toBeVisible();
  await expect(listing.getByRole("button", { name: "Grid view", exact: true })).toBeVisible();
  // In a Project's listing the New menu's Page says where it lands.
  await expect(lists.locator('a[aria-current="page"]')).toHaveCount(0);
  await page.locator(NEW_MENU).click();
  await expect(page.locator(NEW_ITEMS).first()).toHaveText("Page in Tide Tables");
  await page.keyboard.press("Escape");
  const search = page.locator('header input[type="search"]');
  await expect(search).toHaveAttribute("placeholder", "Search in Tide Tables");
  await expect(search).toHaveAccessibleName("Search in Tide Tables");
  await search.fill("gauge");
  await expect(listing).toContainText("Gauge repair log");
  await expect(listing).not.toContainText("Harbour readings");
  await expect(page).toHaveURL(/[?&]project=prj_/);
  await search.fill("");
  await expect(listing.locator(".index-row-link")).toHaveCount(3);
  await page.waitForLoadState("networkidle");
  await capture(page, "project-listing-1280-light");
  await listing.getByRole("link", { name: "Home", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/`);
  await expect(home.getByRole("heading", { level: 1 })).toContainText("Home");
  await home.getByRole("button", { name: "Grid view", exact: true }).click();
  complete("A Project's entry opens its listing, whose search stays inside it");

  await page.goto(`${origin}/pages`);
  const allPages = page.locator("main.page-library");
  await expect(allPages.getByRole("heading", { level: 1 })).toContainText("All Pages");
  await expect(allPages.getByRole("link", { name: "Home", exact: true })).toHaveAttribute(
    "href",
    "/",
  );
  await expect(page.getByRole("group", { name: "Sort" })).toBeVisible();
  for (const gone of [".library-tab", ".project-filter-bar"])
    await expect(page.locator(gone)).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await capture(page, "all-pages-1280-light");
  await allPages.getByRole("link", { name: "Home", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/`);
  await expect(home.getByRole("heading", { level: 1 })).toContainText("Home");
  complete("/pages lists every Page, and Home returns");

  await page.keyboard.press("/");
  await page.keyboard.type("tide");
  await expect(home).toHaveCount(0);
  await expect(page.locator("main")).toContainText("Spring tide notes");
  await expect(page.locator("main")).not.toContainText("Fence posts");
  await capture(page, "home-search-1280-light");
  await page.keyboard.press("Escape");
  await page.goto(`${origin}/`);
  await expect(home.getByRole("heading", { level: 1 })).toContainText("Home");
  complete("A search at Home shows the list");

  await page.goto(`${origin}/projects`);
  // Every Project, last active first, each with a count from its own request.
  await projectsScreen(page, "projects-1280-light", projectCount, "Choir Parts");
  const covers = page.locator("main.projects-view .home-projects > li");
  await expect(covers.locator(".home-project-description").first()).toBeVisible();
  await expect(covers.locator(".home-meta").first()).toContainText(/\d+ Pages?/);
  await covers.first().getByRole("link").click();
  await expect(page).toHaveURL(/\/\?project=prj_/);
  complete("/projects shows every Project as a cover, which leads to its listing");

  for (const [scheme, width] of [
    ["dark", 1280],
    ["light", 768],
    ["dark", 768],
    ["light", 390],
    ["dark", 390],
  ] as const) {
    const view = await open("dev@localhost", scheme, width);
    const main = view.locator("main.library-home");
    await expect(main.locator(".home .home-project")).toHaveCount(projectCount);
    await expect(main.locator(".home .index-card")).toHaveCount(LOOSE.length);
    await expect(main.locator(".home .page-card-preview").first()).toBeVisible({
      timeout: 30_000,
    });
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow at ${width}px ${scheme}`);
    if (width <= 1024) {
      await expect(view.locator("header nav.home-lists")).toHaveCount(0);
      await expect(view.locator("nav.home-lists.dashboard-lists")).toBeVisible();
    } else {
      await expect(view.locator("header nav.home-lists")).toBeVisible();
    }
    await pictureChecks(view, scheme);
    if (width === 390) {
      for (const name of ["Last activity", "Title", "List view"]) {
        const box = await view.getByRole("button", { name, exact: true }).boundingBox();
        assert.ok(box && box.height >= 44, `${name} is a 44px touch target on a phone`);
      }
      const targets = [view.locator(NEW_MENU), ...(await view.locator("nav.home-lists a").all())];
      await view.locator(NEW_MENU).click();
      targets.push(...(await view.locator(NEW_ITEMS).all()));
      for (const target of targets) {
        const box = await target.boundingBox();
        assert.ok(box && box.height >= 44, "the header's links and New are 44px touch targets");
      }
      await view.keyboard.press("Escape");
      // One column of rows, each tall enough to touch.
      await main.getByRole("button", { name: "List view", exact: true }).click();
      const phoneRows = main.locator(".home li.index-row");
      await expect(phoneRows).toHaveCount(projectCount + LOOSE.length);
      for (const index of [0, projectCount]) {
        const box = await phoneRows.nth(index).boundingBox();
        assert.ok(box && box.height >= 44, `row ${index} is a 44px touch target on a phone`);
      }
      assert.ok(await noSidewaysScroll(view), `no sideways overflow in Home's rows (${scheme})`);
      await capture(view, `home-list-${width}-${scheme}`);
      await main.getByRole("button", { name: "Grid view", exact: true }).click();
      // Verify ultra-narrow phones (320px) also fit the header without horizontal overflow.
      await view.setViewportSize({ width: 320, height: 800 });
      assert.ok(await noSidewaysScroll(view), `no sideways overflow at 320px ${scheme}`);
      await view.setViewportSize({ width: 390, height: 800 });
    }
    await capture(view, `home-${width}-${scheme}`);
    if (width === 390) {
      await view.goto(`${origin}/pages`);
      await expect(view.locator("main").getByRole("heading", { level: 1 })).toContainText(
        "All Pages",
      );
      await view.waitForLoadState("networkidle");
      assert.ok(await noSidewaysScroll(view), `no sideways overflow on /pages at ${width}px`);
      await capture(view, `all-pages-${width}-${scheme}`);
    }
    if (width !== 768)
      await projectsScreen(view, `projects-${width}-${scheme}`, projectCount, "Choir Parts");
    await view.context().close();
  }
  complete("Home and /projects stack at 390px and read in dark");

  for (const [scheme, width] of [
    ["light", 1280],
    ["dark", 1280],
    ["light", 390],
    ["dark", 390],
  ] as const) {
    const view = await open("bob@localhost", scheme, width);
    await expect(view.locator("main.library-home")).toBeVisible();
    await expect(view.locator(".home")).toHaveCount(0);
    await expect(view.locator(NEW_MENU)).toBeVisible();
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow when empty at ${width}px`);
    await capture(view, `home-empty-${width}-${scheme}`);
    await projectsScreen(view, `projects-empty-${width}-${scheme}`, 0);
    await looseScreen(view, `loose-empty-${width}-${scheme}`, 0);
    await view.context().close();
  }
  complete("An account with nothing sees the empty state");

  const SCREENS = [
    ["light", 1280],
    ["dark", 1280],
    ["light", 390],
    ["dark", 390],
  ] as const;
  // One Page, in no Project.
  await create(SPARSE[0], null, "viewer", false);
  for (const [scheme, width] of SCREENS) {
    const view = await open("bob@localhost", scheme, width);
    await looseScreen(view, `loose-one-${width}-${scheme}`, 1);
    await view.context().close();
  }
  complete("The Loose Pages view reads with no Pages and with one");

  // Pages and no Projects. The last five made are the newest, and have cards.
  for (const [index, title] of SPARSE.slice(1, SPARSE_FIRST).entries())
    await create(title, null, "viewer", index + 1 >= SPARSE_FIRST - 5);
  for (const [scheme, width] of SCREENS) {
    const view = await open("bob@localhost", scheme, width);
    const main = view.locator("main.library-home");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(
      `Home ${SPARSE_FIRST} Loose Pages`,
    );
    await expect(main.locator(".home .home-project")).toHaveCount(0);
    await expect(main.locator(".home .index-card")).toHaveCount(SPARSE_FIRST);
    await expect(view.locator(NEW_MENU)).toBeVisible();
    await expect(main.locator(".home .page-card-preview").first()).toBeVisible({
      timeout: 30_000,
    });
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow with no Projects at ${width}px`);
    await capture(view, `home-no-projects-${width}-${scheme}`);
    await view.context().close();
  }
  complete("Pages and no Projects: the loose Pages are Home's list");

  // A few Projects and many Loose Pages. The Projects' Pages are the newest.
  for (const [index, title] of SPARSE.slice(SPARSE_FIRST, SPARSE_FIRST + SPARSE_MORE).entries())
    await create(title, null, "viewer", index >= SPARSE_MORE - 4);
  for (const [title, pages] of SPARSE_PROJECTS) {
    const project = await mcp(
      "manage_project",
      { action: "create", title, description: `${title} working notes.`, nonce: nonce() },
      "viewer",
    );
    for (const name of pages) await create(name, project.project_id, "viewer");
    if (title !== SPARSE_PROJECTS[0][0]) continue;
    for (const [scheme, width] of SCREENS) {
      const view = await open("bob@localhost", scheme, width);
      await expect(view.locator("main.library-home .home .home-project")).toHaveCount(1);
      await projectsScreen(view, `projects-one-${width}-${scheme}`, 1, title);
      await view.context().close();
    }
  }
  const looseTotal = SPARSE_FIRST + SPARSE_MORE;
  for (const [scheme, width] of SCREENS) {
    const view = await open("bob@localhost", scheme, width);
    const main = view.locator("main.library-home");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(
      `Home ${SPARSE_PROJECTS.length} Projects · ${looseTotal} Loose Pages`,
    );
    await expect(main.locator(".home .home-project")).toHaveCount(SPARSE_PROJECTS.length);
    await expect(main.locator(".home .index-card")).toHaveCount(looseTotal);
    // The Projects' Pages are the newest, so the Projects lead.
    await expect(main.locator(".home .home-project, .home .index-card").first()).toContainText(
      SPARSE_PROJECTS.at(-1)![0],
    );
    await expect(main.locator(".home")).not.toContainText("Table plan");
    await expect(main.locator(".home .page-card-preview").first()).toBeVisible({
      timeout: 30_000,
    });
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow with many loose at ${width}px`);
    await capture(view, `home-many-loose-${width}-${scheme}`);
    await looseScreen(view, `loose-${width}-${scheme}`, looseTotal);
    await expect(view.locator("main")).not.toContainText("Table plan");
    await expect(view.locator("main.library-view .page-card-preview").first()).toBeVisible({
      timeout: 30_000,
    });
    await view.context().close();
  }
  complete(
    "A few Projects and many loose Pages: Home lists them all, and the Loose Pages view too",
  );

  const long = await mcp(
    "manage_project",
    { action: "create", title: LONG_PROJECT, description: "By year.", nonce: nonce() },
    "viewer",
  );
  for (let index = 0; index < LONG_PAGES; index++)
    await create(`Register ${1900 + index}`, long.project_id, "viewer", index >= LONG_PAGES - 5);
  for (const [scheme, width] of SCREENS) {
    const view = await open("bob@localhost", scheme, width);
    // Near the limit, then at it, without making hundreds of Pages.
    let count = 818;
    await view.route("**/api/tools", async (route) => {
      if (route.request().postDataJSON()?.operation !== "list_pages") return route.continue();
      const response = await route.fetch();
      const answer = await response.json();
      await route.fulfill({
        response,
        json: { ...answer, quota: { ...answer.quota, limit: 900, count } },
      });
    });
    await view.reload();
    const main = view.locator("main.library-home");
    const account = view.locator(".account-actions > summary");
    await expect(account).toHaveAccessibleName("Account, using 818 of 900 Pages");
    await expect(account.locator(".account-usage-dot")).toBeVisible();
    await expect(view.locator(".quota-banner")).toHaveCount(0);
    // Home's listing loaded 50 Pages, all of one Project and all from
    // today. Each Project's count is its record's, the loose Pages are
    // counted unseen, and no Project claims how many changed today: the
    // 51st Page may have too.
    await expect(main.locator(".home .home-meta")).toHaveText([
      `${LONG_PAGES} Pages`,
      "2 Pages",
      "2 Pages",
    ]);
    await expect(main.getByRole("heading", { level: 1 })).toContainText(
      `${looseTotal} Loose Pages`,
    );
    await expect(main.locator(".home .index-card")).toHaveCount(0);
    await expect(main.getByRole("button", { name: "Load more Pages" })).toBeVisible();
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow near the limit at ${width}px`);
    await capture(view, `home-near-limit-${width}-${scheme}`);
    await account.click();
    await expect(view.locator(".account-usage")).toContainText("818 of 900 Pages");
    await view.screenshot({ path: `${output}/account-near-limit-${width}-${scheme}.png` });

    count = 900;
    await view.reload();
    await expect(view.locator(".quota-banner")).toContainText("You're using 900 of 900 Pages");
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow at the limit at ${width}px`);
    await capture(view, `home-at-limit-${width}-${scheme}`);
    await view.getByRole("button", { name: "Review Pages", exact: true }).click();
    await expect(view).toHaveURL(`${origin}/pages`);
    // The list behind the button may still be loading through the route.
    await view.unrouteAll({ behavior: "ignoreErrors" });
    await view.context().close();
  }
  complete(
    "Newest Pages all in one Project, near the limit: true counts, Load more, usage in the menu, a banner at the limit",
  );

  assert.deepEqual(report.errors, [], `unexpected pageerrors: ${report.errors.join("; ")}`);
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
} catch (error) {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  report.failure = message;
  report.errors.push(message);
  for (const [index, p] of openPages.entries())
    await p.screenshot({ path: `${output}/failure-${index}.png` }).catch(() => {});
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2)).catch(
    () => {},
  );
  throw error;
} finally {
  await browser.close();
}
