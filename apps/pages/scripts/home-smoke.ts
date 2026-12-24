// Home (`/`) E2E. Seeds more Projects than Home shows, Pages in and out of
// them, and one Project another person shares, then checks in a real browser:
//   1. Home holds Jump back in, Projects, Loose Pages and Also changed, and
//      none of the list's Sort, Grid/List or grouping controls.
//   2. Projects shows 8 covers, last active first, with the count of the rest
//      in its caption and a link to /projects.
//   3. "See everything that changed" opens the full list at /pages with its
//      controls, and the Home tab returns.
//   4. A search at Home shows the list, and clearing it restores Home.
//   5. An account with nothing sees the empty state, not empty sections.
//   6. Nothing overflows sideways at 390px.
//   7. An account with Pages and no Projects gets Loose Pages as its main
//      list, with its count and the way to all of them.
//   8. An account with a few Projects and many Loose Pages gets the card:
//      the newest four, the true count, and the full list behind it. On a
//      phone the card sits below Projects. The list is the Loose Pages
//      view: its own head, Sort and a grid of Page cards, with none, one
//      and many Pages.
//   9. /projects shows every Project as Home's cover, in Home's order, for
//      an account with none, one and many.
//  10. An account whose newest 50 Pages are all in one Project, near its Page
//      limit: true counts, a card with no loose Page to show and its link at
//      the end. Usage is in the account menu with a dot on the avatar, and
//      a banner shows only at the limit.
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
const LOOSE_LIST = "/pages?show=owned&project=none";

// Pages that open with a picture: one in Jump back in, the only Page of a
// Project, and the newest Page of a Project with two.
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
  complete("Seeded 11 Projects, their Pages and 6 loose Pages");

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
    await expect(main.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
    await expect(main.getByRole("button", { name: "New Project", exact: true })).toBeVisible();
    await expect(main.locator(".home-projects > li")).toHaveCount(count);
    if (count === 0) await expect(main).toContainText("No Projects yet");
    if (first) await expect(main.locator(".home-projects > li").first()).toContainText(first);
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow on /projects (${name})`);
    await capture(view, name);
  };

  /**
   * Home's previews of Pages that open with a picture, in `view`:
   * - Jump back in: at most 8px of the capture's own margin is left beside
   *   and above the picture.
   * - A cover sheet: the picture starts at the sheet's top edge.
   * - A Project with one Page: its sheet is level, centred and wider, and
   *   shows its capture's whole width.
   * A Page that opens with text keeps the capture as it is.
   */
  const pictureChecks = async (view: Page, scheme: "light" | "dark") => {
    const main = view.locator("main.library-home");
    const shown = (scope: string) =>
      main.locator(`${scope} img.page-card-image[data-theme="${scheme}"]`);
    const face = main.locator(".home-card", { hasText: "Lamp oil" });
    await expect(shown(".home-card").first()).toBeVisible({ timeout: 30_000 });
    const picture = face.locator(`[data-leads="image"] img[data-theme="${scheme}"]`);
    await expect(picture).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(640);
    const [box, image] = await Promise.all([
      face.locator(".home-card-preview").boundingBox(),
      picture.boundingBox(),
    ]);
    assert.ok(box && image);
    // Where the capture's content starts, in the preview's own pixels.
    const scale = Math.max(image.width / 640, image.height / 480);
    const drawn = 640 * scale;
    const inset = image.x + (image.width - drawn) / 2 + 30 * scale - box.x;
    const top = image.y + 22 * scale - box.y;
    // A phone's preview is taller than the capture, so it crops the sides.
    assert.ok(inset <= 8, `picture inset ${inset}px of ${box.width}px (${scheme})`);
    assert.ok(top >= -2 && top <= 8, `picture top ${top}px (${scheme})`);
    const text = main.locator(".home-card", { hasText: "Fence posts" });
    await expect(text.locator(`img[data-theme="${scheme}"]`)).toBeVisible();
    await expect(text.locator('[data-leads="image"]')).toHaveCount(0);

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
   * count, New Page), Sort, and `count` Page cards in a grid. No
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
    await expect(main.getByRole("button", { name: "New Page", exact: true })).toHaveCount(1);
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
  await expect(home.getByRole("heading", { name: "Jump back in" })).toBeVisible();
  await expect(home.locator(".home-recent > li")).toHaveCount(5);
  await expect(home.locator(".home-projects > li")).toHaveCount(8);
  await expect(home.locator(".home-caption")).toContainText("8 of 11, last active first");
  await expect(home.getByRole("link", { name: "All 11 Projects" })).toHaveAttribute(
    "href",
    "/projects",
  );
  // The Project that changed last leads.
  await expect(home.locator(".home-projects > li").first()).toContainText("Choir Parts");
  await expect(home.locator(".home-projects > li").first()).toContainText("Shared with you");
  await expect(home.locator(".home-loose")).toContainText("6 Pages · not in a Project");
  await expect(home.locator(".home-loose-pages > li")).toHaveCount(4);
  await expect(home.getByRole("heading", { name: "Also changed" })).toBeVisible();
  for (const name of ["Grid", "List", "By date", "By Project", "Last activity", "Title"])
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Sort" })).toHaveCount(0);
  // Home reaches each list by a link in the header at desktop width; no tab row.
  const lists = page.locator("header").getByRole("navigation", { name: "Lists" });
  for (const [name, href] of [
    ["All Pages", "/pages"],
    ["Shared with you", "/?show=shared"],
    ["Trash", "/trash"],
  ])
    await expect(lists.getByRole("link", { name, exact: true })).toHaveAttribute("href", href);
  await expect(
    page.locator("header").getByRole("button", { name: "New Page", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".library-tab")).toHaveCount(0);
  // Let the card previews land before the capture.
  await expect(home.locator(".home-recent .page-card-preview")).toHaveCount(5, { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  await pictureChecks(page, "light");
  await capture(page, "home-1280-light");
  complete("Home holds its four sections and none of the list controls");

  await home.getByRole("link", { name: "See everything that changed" }).click();
  await expect(page).toHaveURL(`${origin}/pages`);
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
  await expect(home.getByRole("heading", { name: "Jump back in" })).toBeVisible();
  complete("See everything that changed opens the full list, and Home returns");

  await page.keyboard.press("/");
  await page.keyboard.type("tide");
  await expect(home).toHaveCount(0);
  await expect(page.locator("main")).toContainText("Spring tide notes");
  await expect(page.locator("main")).not.toContainText("Fence posts");
  await capture(page, "home-search-1280-light");
  await page.keyboard.press("Escape");
  await page.goto(`${origin}/`);
  await expect(home.getByRole("heading", { name: "Jump back in" })).toBeVisible();
  complete("A search at Home shows the list");

  await home.getByRole("link", { name: "All 11 Projects" }).click();
  await expect(page).toHaveURL(`${origin}/projects`);
  // Every Project, in Home's order, each with a count from its own request.
  await projectsScreen(page, "projects-1280-light", 11, "Choir Parts");
  const covers = page.locator("main.projects-view .home-projects > li");
  await expect(covers.locator(".home-project-description").first()).toBeVisible();
  await expect(covers.locator(".home-meta").first()).toContainText(/\d+ Pages?/);
  await covers.first().getByRole("link").click();
  await expect(page).toHaveURL(/\/project\/prj_/);
  complete("All Projects opens /projects, which shows every Project as a cover");

  // At 768px compact width, list links hold their exact position from Home's
  // loading skeleton through loaded rows (no horizontal or vertical jump).
  {
    const steady = await open("dev@localhost", "light", 768);
    await steady.evaluate(async () => {
      localStorage.clear();
      for (const db of (await indexedDB.databases?.()) ?? [])
        if (db.name) indexedDB.deleteDatabase(db.name);
    });
    let releaseListing!: () => void;
    let listingHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      listingHeld = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseListing = resolve;
    });
    let intercepted = false;
    await steady.route("**/api/tools", async (route) => {
      const body = route.request().postData() ?? "";
      if (!intercepted && body.includes('"list_pages"')) {
        intercepted = true;
        listingHeld();
        await gate;
      }
      await route.continue();
    });
    const navDone = steady.goto(`${origin}/`);
    await held;
    await expect(steady.locator("main.library-home .home-skeleton-heading").first()).toBeVisible({
      timeout: 10_000,
    });
    const nav = steady.locator("main.library-home .home-recent-head nav.home-lists");
    await expect(nav).toBeVisible({ timeout: 10_000 });
    const loadingBox = await nav.boundingBox();
    assert.ok(loadingBox, "compact list nav renders in the Home skeleton heading row");
    releaseListing();
    await navDone;
    await expect(steady.locator("main.library-home .home-recent > li")).toHaveCount(5, {
      timeout: 30_000,
    });
    const loadedBox = await nav.boundingBox();
    assert.ok(loadedBox, "compact list nav remains in the Jump back in heading row");
    assert.ok(
      Math.abs(loadingBox.x - loadedBox.x) <= 1 && Math.abs(loadingBox.y - loadedBox.y) <= 1,
      `compact list nav jumped on load at 768px: loading=(${Math.round(loadingBox.x)},${Math.round(loadingBox.y)}) loaded=(${Math.round(loadedBox.x)},${Math.round(loadedBox.y)})`,
    );
    await steady.context().close();
  }
  complete("Compact Home list links stay fixed from skeleton to loaded at 768px");

  for (const [scheme, width] of [
    ["dark", 1280],
    ["light", 768],
    ["dark", 768],
    ["light", 390],
    ["dark", 390],
  ] as const) {
    const view = await open("dev@localhost", scheme, width);
    const main = view.locator("main.library-home");
    await expect(main.locator(".home-projects > li")).toHaveCount(8);
    await expect(main.locator(".home-recent .page-card-preview")).toHaveCount(5, {
      timeout: 30_000,
    });
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow at ${width}px ${scheme}`);
    if (width <= 1024) {
      await expect(view.locator("header nav.home-lists")).toHaveCount(0);
      await expect(main.locator(".home-recent-head nav.home-lists")).toBeVisible();
    } else {
      await expect(view.locator("header nav.home-lists")).toBeVisible();
    }
    await pictureChecks(view, scheme);
    if (width === 390) {
      for (const name of ["New Page", "New Project"]) {
        const box = await view.getByRole("button", { name, exact: true }).boundingBox();
        assert.ok(box && box.height >= 44, `${name} is a 44px touch target on a phone`);
      }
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
    if (width !== 768) await projectsScreen(view, `projects-${width}-${scheme}`, 11, "Choir Parts");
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
    await expect(view.locator(".home-recent")).toHaveCount(0);
    await expect(view.locator(".home-loose")).toHaveCount(0);
    await expect(view.getByRole("button", { name: "New Page", exact: true })).toBeVisible();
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
    await expect(main.locator(".home-recent > li")).toHaveCount(5);
    await expect(main.locator(".home-heading")).toHaveText([
      "Jump back in",
      "Projects",
      "Loose Pages",
    ]);
    await expect(main.locator(".home-projects")).toHaveCount(0);
    await expect(main.locator(".home-loose")).toHaveCount(0);
    await expect(main.getByRole("button", { name: "New Project", exact: true })).toBeVisible();
    const list = main.locator("section", {
      has: view.getByRole("heading", { name: "Loose Pages", exact: true }),
    });
    await expect(list.locator(".home-caption")).toHaveText(
      `${SPARSE_FIRST} Pages · not in a Project`,
    );
    await expect(list.locator(".home-row")).toHaveCount(12);
    await expect(main.locator(".home-recent .page-card-preview")).toHaveCount(5, {
      timeout: 30_000,
    });
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow with no Projects at ${width}px`);
    await capture(view, `home-no-projects-${width}-${scheme}`);
    if (scheme === "light") {
      await list.getByRole("link", { name: `All ${SPARSE_FIRST} Loose Pages` }).click();
      await expect(view).toHaveURL(`${origin}${LOOSE_LIST}`);
      await expect(view.locator(".index-card-link")).toHaveCount(SPARSE_FIRST);
      // The way back is Home.
      await view.getByRole("link", { name: "Home", exact: true }).click();
      await expect(view).toHaveURL(`${origin}/`);
    }
    await view.context().close();
  }
  complete("Pages and no Projects: Loose Pages is the main list");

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
      await expect(view.locator("main.library-home .home-projects > li")).toHaveCount(1);
      await projectsScreen(view, `projects-one-${width}-${scheme}`, 1, title);
      await view.context().close();
    }
  }
  const looseTotal = SPARSE_FIRST + SPARSE_MORE;
  for (const [scheme, width] of SCREENS) {
    const view = await open("bob@localhost", scheme, width);
    const main = view.locator("main.library-home");
    await expect(main.locator(".home-projects > li")).toHaveCount(SPARSE_PROJECTS.length);
    const card = main.locator(".home-loose");
    await expect(card).toContainText(`${looseTotal} Pages · not in a Project`);
    await expect(card.locator(".home-loose-pages > li")).toHaveCount(4);
    await expect(main.getByRole("heading", { name: "Also changed" })).toBeVisible();
    const [projects, loose] = await Promise.all([
      main.locator(".home-projects").boundingBox(),
      card.boundingBox(),
    ]);
    assert.ok(
      projects && loose && loose.y >= projects.y + projects.height,
      `the Loose Pages card sits below Projects at ${width}px`,
    );
    await expect(main.locator(".home-recent .page-card-preview")).toHaveCount(5, {
      timeout: 30_000,
    });
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow with many loose at ${width}px`);
    await capture(view, `home-many-loose-${width}-${scheme}`);
    if (scheme === "light" && width === 390) {
      await card.getByRole("link", { name: "See all Loose Pages" }).click();
      await expect(view).toHaveURL(`${origin}${LOOSE_LIST}`);
    }
    await looseScreen(view, `loose-${width}-${scheme}`, looseTotal);
    await expect(view.locator("main")).not.toContainText("Table plan");
    await expect(view.locator("main.library-view .page-card-preview").first()).toBeVisible({
      timeout: 30_000,
    });
    await view.context().close();
  }
  complete("A few Projects and many Loose Pages: the card counts them all and opens their list");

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
    await expect(main.locator(".home-projects .home-meta")).toHaveText([
      `${LONG_PAGES} Pages`,
      "2 Pages",
      "2 Pages",
    ]);
    const card = main.locator(".home-loose");
    await expect(card).toContainText(`${looseTotal} Pages · not in a Project`);
    await expect(card.locator(".home-loose-pages")).toHaveCount(0);
    if (width === 1280) {
      const [box, link] = await Promise.all([
        card.boundingBox(),
        card.getByRole("link", { name: "See all Loose Pages" }).boundingBox(),
      ]);
      assert.ok(box && link && box.x + box.width - (link.x + link.width) < 20, "See all ends it");
    }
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
    "Newest Pages all in one Project, near the limit: true counts, usage in the menu, a banner at the limit",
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
