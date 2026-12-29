// List screens E2E. One account goes from nothing, to one Page of each kind,
// to many, and at each stage a real browser checks every list screen:
//   1. Each starts with the Home link, then its heading, with no tab row and
//      no Project chit bar: Your Pages (/?show=owned), a search, Shared with
//      you (/?show=shared), Loose Pages and Trash (/trash).
//   2. Every screen has the dashboard's links (Home, Shared with you, Trash)
//      with the current one marked, and each list's Home link returns.
//   3. The header's New menu makes Pages and Projects; no list head does.
//   4. Your Pages keeps the list display and By Project, whose loose group is
//      "Loose Pages". Shared with you offers no By Project.
//   5. Trash opens from its address, survives a reload and Back leaves it.
//   6. A `project` in the library's search (/?project=<id>) opens that
//      Project's listing at /project/<id>.
//   7. An address that names nothing lands on Home with the notice.
//   8. Sort is two segments on Your Pages, Loose Pages and a search: a choice
//      is in the address and Back restores the other.
//   9. Nothing overflows sideways at 390px.
//  10. Shared with you shows its Pages by person: two local accounts share
//      with a third, which sees a table for each with their name, initials
//      and count, and its access on every card and row. By date is one list,
//      newest change first, kept in the address.
// It captures each screen in light and dark at 1280px and 390px.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import {
  createMcpClient,
  createStepLogger,
  launchSmokeBrowser,
  signIn,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";
import { projectListingAddress } from "./page-address.mjs";

interface ListsReport {
  completed: string[];
  errors: string[];
  cleaned: boolean;
  failure: string | null;
}

const { origin, output, keys } = await smokeEnv({
  defaultOutput: "/tmp/pages-lists-e2e",
  requireKeys: true,
  keyHint: "Run through local-sharing-e2e.mjs --lists for fixture API keys",
});
const report: ListsReport = { completed: [], errors: [], cleaned: false, failure: null };
const complete = createStepLogger("Lists E2E", report);

const callMcp = createMcpClient({ origin, keys, driver: "Lists E2E agent" });
// `viewer` is bob@localhost, the account under test. Alice and the local
// developer share Pages with it from their own browser sessions (ALICE, DEV).
async function mcp(operation: string, args: Record<string, unknown>, who = "viewer"): Promise<any> {
  const { isError, body } = await callMcp(who, operation, args);
  assert.notEqual(isError, true, `${who} ${operation}: ${JSON.stringify(body)}`);
  return body;
}
const nonce = () => crypto.randomUUID();

const ME = "bob@localhost";
// The accounts that share with ME, and the names the local issuer gives them.
const ALICE = { email: "alice@localhost", name: "Alice Example", initials: "AE" };
const DEV = { email: "dev@localhost", name: "Local Developer", initials: "LD" };
type Sharer = typeof ALICE;
const SHARED = "/?show=shared";
const LOOSE = "/?show=owned&project=none";
const VIEWS = [
  [1280, "light"],
  [1280, "dark"],
  [390, "light"],
  [390, "dark"],
] as const;
type Stage = "empty" | "one" | "many";

const PLACES = ["Shed", "Pier", "Barn", "Mill"];
const KINDS = ["inventory", "repairs", "ledger"];
const BODY = (title: string) =>
  `## ${title}\n\nWhere the spare parts are kept and who to ask for them.\n\n- Count the stock\n- Mend what broke\n- Write it in the book`;

const browser = await launchSmokeBrowser({ isolateNetwork: true });
const openPages: Page[] = [];

async function capture(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${output}/${name}.png`, fullPage: true });
}
const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

try {
  const create = (title: string, projectId: string | null = null, who = "viewer") =>
    mcp(
      "create_page",
      { title, ...(projectId && { project_id: projectId }), markdown: BODY(title), nonce: nonce() },
      who,
    );
  const trash = async (title: string) => {
    const made = await create(title);
    await mcp("delete_page", { page_id: made.page_id, nonce: nonce() });
  };
  const me = (await mcp("list_pages", { limit: 1 })).principal;
  assert.ok(me, "expected the account's principal from list_pages");
  // A Page records its owner's name from the session that creates it, so
  // each sharer creates and shares from a signed-in browser of their own.
  const sessions = new Map<string, Promise<Page>>();
  const asPerson = async (who: Sharer, operation: string, args: Record<string, unknown>) => {
    if (!sessions.has(who.email)) sessions.set(who.email, signIn(browser, origin, who.email));
    const { status, body } = await tool(await sessions.get(who.email)!, operation, args);
    assert.equal(status, 200, `${who.email} ${operation}: ${JSON.stringify(body)}`);
    return body as any;
  };
  const shareWithMe = async (title: string, role: string, from: Sharer = ALICE) => {
    const made = await asPerson(from, "create_page", {
      title,
      markdown: BODY(title),
      nonce: nonce(),
    });
    await asPerson(from, "manage_page_access", {
      page_id: made.page_id,
      action: "set_role",
      principal: me,
      role,
      // The Page's first grant.
      expected_revision: 0,
      nonce: nonce(),
    });
  };

  const view = await signIn(browser, origin, ME, {
    onPage: (p) => openPages.push(p),
    onError: (error) => report.errors.push(`${ME}: ${error.message}`),
  });

  /** The head every list screen has, and the chrome none of them has. */
  const head = async (title: string, current: string | null = null) => {
    const main = view.locator("main");
    await expect(main.locator("a.index-back-link")).toHaveAttribute("href", "/");
    await expect(main.locator("a.index-back-link")).toHaveText(/Home/);
    if ((view.viewportSize()?.width ?? 1280) < 600) {
      const home = (await main.locator(".get-started").count())
        ? view.getByRole("navigation", { name: "Lists" }).getByRole("link", { name: "Home" })
        : main.locator("a.index-back-link");
      const box = await home.boundingBox();
      assert.ok((box?.height ?? 0) >= 44, `the phone's Home link is ${box?.height}px tall`);
    }
    await expect(main.locator("h1")).toContainText(title);
    await expect(
      view.locator(".library-tab, .project-chit, .library-workspace-bar, .project-filter-bar"),
    ).toHaveCount(0);
    await expect(view.getByRole("group", { name: "Show" })).toHaveCount(0);
    await expect(
      main.locator(".library-list-heading").getByRole("button", { name: "New Page" }),
    ).toHaveCount(0);
    await expect(view.locator("header details.header-new > summary")).toBeVisible();
    const marked = view.locator('nav.home-lists a[aria-current="page"]');
    if (current) await expect(marked).toHaveText(current);
    else await expect(marked).toHaveCount(0);
  };

  /** Each screen at one stage, in every width and scheme. */
  const screens = async (stage: Stage, counts: { mine: number; shared: number; trash: number }) => {
    const pages = (count: number) => `${count} ${count === 1 ? "Page" : "Pages"}`;
    for (const [width, scheme] of VIEWS) {
      await view.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await view.emulateMedia({ colorScheme: scheme });
      const shot = async (name: string) => {
        await view.waitForLoadState("networkidle");
        assert.ok(await noSidewaysScroll(view), `no sideways overflow: ${name} ${stage} ${width}`);
        await capture(view, `${name}-${stage}-${width}-${scheme}`);
      };
      const main = view.locator("main");

      await view.goto(`${origin}/`);
      const lists = view.getByRole("navigation", { name: "Lists" });
      await expect(lists.getByRole("link", { name: "Home" })).toHaveAttribute("href", "/");
      await expect(lists.locator('a[aria-current="page"]')).toHaveText("Home");
      await expect(lists.getByRole("link", { name: "Shared with you" })).toHaveAttribute(
        "href",
        SHARED,
      );
      await expect(lists.getByRole("link", { name: "Trash" })).toHaveAttribute("href", "/trash");
      // An account with nothing sees Get started on Home. On a phone
      // (<= 640px, matching get-started.css) it offers Blank Page above the
      // fold.
      if (!counts.mine && !counts.shared) {
        await expect(main).toContainText("Get started");
        if (width <= 640)
          await expect(main.getByRole("button", { name: "Blank Page" })).toBeVisible();
      }
      await shot("home");

      // Your Pages counts the account's own Pages, in a Project or not.
      await view.goto(`${origin}/?show=owned`);
      if (counts.mine)
        await expect(main.locator(".library-list-note")).toHaveText(pages(counts.mine));
      else await expect(main).toContainText("You have no Pages yet.");
      await head("Your Pages");
      await shot("your-pages");

      await view.goto(`${origin}/?q=ledger`);
      await head("Search results");
      if (counts.mine) await expect(main).toContainText("Shed ledger");
      else await expect(main).toContainText("No Pages match");
      await shot("search");

      await view.goto(`${origin}${SHARED}`);
      await head("Shared with you", "Shared with you");
      await expect(view.getByRole("button", { name: "By Project" })).toHaveCount(0);
      await expect(view.getByRole("group", { name: "Group by" })).toHaveCount(0);
      if (counts.shared) {
        await expect(main.locator(".library-list-note")).toHaveText(
          new RegExp(`^${pages(counts.shared)} · \\d (person|people)$`),
        );
        // Every shared Page sits in its owner's table.
        await expect(main.locator(".person-table", { hasText: ALICE.name })).toHaveCount(1);
        // A phone shows three of a person's Pages, then a button for the rest:
        // of the six here, four are one person's.
        await expect(main.locator(".person-card")).toHaveCount(
          width < 600 && counts.shared === 6 ? 5 : counts.shared,
        );
      } else await expect(main).toContainText("Nothing is shared with you yet.");
      await shot("shared");

      await view.goto(`${origin}${LOOSE}`);
      await head("Loose Pages");
      await shot("loose");

      await view.goto(`${origin}/trash`);
      await expect(view.locator("main.trash-view")).toBeVisible();
      await head("Trash", "Trash");
      if (counts.trash) {
        await expect(main.getByRole("button", { name: "Empty Trash" })).toBeVisible();
        await expect(main.getByRole("button", { name: "Restore" })).toHaveCount(counts.trash);
      } else await expect(main).toContainText("Trash is empty.");
      await shot("trash");
    }
    await view.setViewportSize({ width: 1280, height: 900 });
    await view.emulateMedia({ colorScheme: "light" });
  };

  await screens("empty", { mine: 0, shared: 0, trash: 0 });
  complete("An account with nothing: every list screen has its head and its empty state");

  await create("Shed ledger");
  await shareWithMe("Choir alto line", "editor");
  await trash("Old rota");
  await screens("one", { mine: 1, shared: 1, trash: 1 });
  complete("One Page of each kind: each list counts it");

  const projects: string[] = [];
  for (const title of ["Harvest Supper", "Footpath Survey"]) {
    const project = await mcp("manage_project", {
      action: "create",
      title,
      description: `${title} working notes.`,
      nonce: nonce(),
    });
    projects.push(project.project_id);
    for (const page of ["Plan", "Shopping list", "Rota"])
      await create(`${title}: ${page}`, project.project_id);
  }
  const loose = PLACES.flatMap((place) => KINDS.map((kind) => `${place} ${kind}`)).filter(
    (title) => title !== "Shed ledger",
  );
  for (const title of loose) await create(title);
  for (const [index, part] of ["soprano", "tenor", "bass"].entries())
    await shareWithMe(`Choir ${part} line`, index % 2 ? "viewer" : "commenter");
  // A second owner, whose Pages are the most recently changed.
  await shareWithMe("Bell ringing rota", "viewer", DEV);
  await shareWithMe("Tower key holders", "editor", DEV);
  for (const title of ["Spent candles", "Last year's fete", "Broken gauge", "Duplicate keys"])
    await trash(title);
  await screens("many", { mine: 6 + 1 + loose.length, shared: 6, trash: 5 });
  complete("Many Pages: each list holds them at both widths and in both schemes");

  // Shared with you: a table for each owner, most recently changed first.
  const arrange = (name: string) =>
    view.getByRole("group", { name: "Arrange" }).getByRole("button", { name, exact: true });
  for (const [width, scheme] of VIEWS) {
    await view.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    await view.emulateMedia({ colorScheme: scheme });
    await view.goto(`${origin}${SHARED}`);
    await expect(view.locator("main .library-list-note")).toHaveText("6 Pages · 2 people");
    // Shared with you has no sort: By person or By date, then the display.
    await expect(view.getByRole("group", { name: "Sort" })).toHaveCount(0);
    await expect(arrange("By person")).toHaveAttribute("aria-pressed", "true");
    const tables = view.locator("main .person-table");
    await expect(tables).toHaveCount(2);
    for (const [index, who, count, titles] of [
      [0, DEV, "2 Pages", ["Tower key holders", "Bell ringing rota"]],
      [
        1,
        ALICE,
        "4 Pages",
        ["Choir bass line", "Choir tenor line", "Choir soprano line", "Choir alto line"],
      ],
    ] as const) {
      const table = tables.nth(index);
      await expect(table.getByRole("heading", { level: 2 })).toHaveText(who.name);
      // A phone shows the count alone.
      await expect(table.locator(".person-count")).toHaveText(
        width < 600 ? count : `shared ${count} with you`,
        { useInnerText: true },
      );
      await expect(table.locator(".person-initials")).toHaveText(who.initials);
      // A phone folds a table after three Pages; cards fold after eight.
      const folded = width < 600 && titles.length > 3;
      await expect(table.locator(".person-card-title")).toHaveText(
        folded ? titles.slice(0, 3) : [...titles],
      );
      const more = table.locator("button.person-more");
      await expect(more).toHaveCount(folded ? 1 : 0);
      if (folded) {
        await expect(more).toHaveText(`Show 1 more from ${who.name.split(" ")[0]}`);
        await more.focus();
        await view.keyboard.press("Enter");
        await expect(table.locator(".person-card-title")).toHaveText([...titles]);
        await expect(more).toHaveCount(0);
        // The Page the button revealed takes the keyboard's place.
        await expect(table.locator("a.person-card-link").nth(3)).toBeFocused();
      }
    }
    const access = (index: number) =>
      tables.nth(index).locator(".person-card-meta > span:first-child");
    await expect(access(0)).toHaveText(["Can edit", "Can view"]);
    await expect(access(1)).toHaveText(["Can comment", "Can view", "Can comment", "Can edit"]);
    // No owner's address is on the screen or in the listing it drew from.
    const shown = await view.locator("main").innerText();
    const listed = JSON.stringify((await mcp("list_pages", { access: "shared" })).pages);
    for (const who of [ALICE, DEV]) {
      assert.ok(!shown.includes(who.email), `${who.email} is shown`);
      assert.ok(!listed.includes(who.email), `${who.email} is listed`);
    }
    assert.match(listed, /"owner":\{"key":"[\w-]{16}","name":"Alice Example"\}/);
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow: owners ${width}`);
    await capture(view, `shared-owners-many-${width}-${scheme}`);

    // By date: one grid, newest change first, kept in the address.
    await arrange("By date").click();
    await expect(view).toHaveURL(`${origin}${SHARED}&group=none`);
    await expect(tables).toHaveCount(0);
    await expect(view.locator("main .index-card-title")).toHaveText([
      "Tower key holders",
      "Bell ringing rota",
      "Choir bass line",
      "Choir tenor line",
      "Choir soprano line",
      "Choir alto line",
    ]);
    await expect(view.locator("main .index-card-access")).toHaveCount(6);
    // The thumb has finished sliding to By date.
    await view.waitForTimeout(300);
    assert.ok(await noSidewaysScroll(view), `no sideways overflow: shared by date ${width}`);
    await capture(view, `shared-by-date-many-${width}-${scheme}`);
    await view.goBack();
    await expect(view).toHaveURL(`${origin}${SHARED}`);
    await expect(tables).toHaveCount(2);

    // The list groups by owner too, and its third column is the access.
    await view
      .getByRole("group", { name: "Display" })
      .getByRole("button", { name: "List" })
      .click();
    const groups = view.locator("main .library-group");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(0).locator(".library-owner-count")).toHaveText("shared 2 Pages");
    // A phone's list has no third column: the access sits beside the time.
    const accessCells = groups
      .nth(0)
      .locator(width < 600 ? ".index-row-access" : ".index-cell-source");
    await expect(accessCells).toHaveText(["Can edit", "Can view"]);
    for (const cell of await accessCells.all()) await expect(cell).toBeVisible();
    if (width >= 600) {
      await expect(view.locator("main .index-column-source")).toBeVisible();
      await expect(view.locator("main .index-column-source")).toHaveText("Access");
    }
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow: owners list ${width}`);
    await capture(view, `shared-owners-list-many-${width}-${scheme}`);
    await view
      .getByRole("group", { name: "Display" })
      .getByRole("button", { name: "Grid" })
      .click();
  }
  await view.setViewportSize({ width: 1280, height: 900 });
  await view.emulateMedia({ colorScheme: "light" });
  // By person and By date take the keyboard, with a 1px focus ring.
  await view.goto(`${origin}${SHARED}`);
  await arrange("By date").focus();
  const arrangeRing = await arrange("By date").evaluate(
    (button) => `${getComputedStyle(button).outline} ${getComputedStyle(button).boxShadow}`,
  );
  assert.match(
    arrangeRing,
    /solid 1px|1px solid| 0px 0px 0px 1px/,
    `By date's focus ring: ${arrangeRing}`,
  );
  await view.keyboard.press("Enter");
  await expect(arrange("By date")).toHaveAttribute("aria-pressed", "true");
  await expect(view.locator("main .person-table")).toHaveCount(0);
  await arrange("By person").click();
  await expect(view.locator("main .person-table")).toHaveCount(2);
  complete("Shared with you shows Pages by person or by date, with each Page's access");
  // Sort is two segments on every list that has an order. A choice is in
  // the address, and Back restores the other.
  const segment = (name: string) =>
    view.getByRole("group", { name: "Sort" }).getByRole("button", { name, exact: true });
  for (const [name, address, sorted] of [
    ["your-pages", "/?show=owned", "/?show=owned&sort=title"],
    ["loose", LOOSE, `${LOOSE}&sort=title`],
    ["search", "/?q=ledger", "/?q=ledger&sort=title"],
  ]) {
    for (const [width, scheme] of VIEWS) {
      await view.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await view.emulateMedia({ colorScheme: scheme });
      await view.goto(`${origin}${address}`);
      await expect(segment("Last activity")).toHaveAttribute("aria-pressed", "true");
      await expect(segment("Title")).toHaveAttribute("aria-pressed", "false");
      await expect(view.getByRole("button", { name: /^Sort: / })).toHaveCount(0);
      await segment("Title").click();
      await expect.poll(() => new URL(view.url()).searchParams.get("sort")).toBe("title");
      assert.equal(new URL(view.url()).pathname, new URL(sorted, origin).pathname);
      await expect(segment("Title")).toHaveAttribute("aria-pressed", "true");
      await expect(segment("Last activity")).toHaveAttribute("aria-pressed", "false");
      // Both segments are one row, and each shows its whole label.
      const boxes = await Promise.all(
        ["Last activity", "Title"].map((label) => segment(label).boundingBox()),
      );
      assert.equal(boxes[0]?.y, boxes[1]?.y, `Sort is one row: ${name} ${width}`);
      // The thumb is half the switch, so the segments must be equal halves.
      assert.ok(
        Math.abs((boxes[0]?.width ?? 0) - (boxes[1]?.width ?? 1)) < 1,
        `Sort's segments are equal: ${name} ${width}: ${boxes[0]?.width} ${boxes[1]?.width}`,
      );
      const clipped = await view
        .locator(".library-sort-switch button")
        .evaluateAll((buttons) => buttons.filter((b) => b.scrollWidth > b.clientWidth).length);
      assert.equal(clipped, 0, `Sort labels fit: ${name} ${width}`);
      await view.waitForLoadState("networkidle");
      assert.ok(await noSidewaysScroll(view), `no sideways overflow: sort ${name} ${width}`);
      await capture(view, `sort-title-${name}-many-${width}-${scheme}`);
      await view.goBack();
      await expect(view).toHaveURL(`${origin}${address}`);
      await expect(segment("Last activity")).toHaveAttribute("aria-pressed", "true");
    }
  }
  // The keyboard reaches both segments, and the focus ring is 1px.
  await view.setViewportSize({ width: 1280, height: 900 });
  await view.emulateMedia({ colorScheme: "light" });
  await view.goto(`${origin}/?show=owned`);
  await segment("Last activity").focus();
  await view.keyboard.press("Tab");
  await expect(segment("Title")).toBeFocused();
  const ring = await segment("Title").evaluate((button) => {
    const style = getComputedStyle(button);
    return `${style.outlineWidth} ${style.outlineStyle} ${style.boxShadow}`;
  });
  assert.match(ring, /(^1px solid)|( 0px 0px 0px 1px)/, `Sort's focus ring: ${ring}`);
  await view.keyboard.press("Enter");
  await expect(view).toHaveURL(`${origin}/?show=owned&sort=title`);
  // With reduced motion the thumb moves at once.
  await view.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(
    await view
      .locator(".library-sort-switch")
      .evaluate((group) => getComputedStyle(group, "::before").transitionDuration),
    "0s",
  );
  await view.emulateMedia({ reducedMotion: "no-preference" });
  assert.notEqual(
    await view
      .locator(".library-sort-switch")
      .evaluate((group) => getComputedStyle(group, "::before").transitionDuration),
    "0s",
  );
  complete(
    "Sort is two segments on each list: in the address, restored by Back, keyboard and motion",
  );

  // Home's links and the lists' way back.
  const main = view.locator("main");
  const lists = view.getByRole("navigation", { name: "Lists" });
  for (const [link, address, title] of [
    ["Shared with you", SHARED, "Shared with you"],
    ["Trash", "/trash", "Trash"],
  ]) {
    await view.goto(`${origin}/`);
    await lists.getByRole("link", { name: link }).click();
    await expect(view).toHaveURL(`${origin}${address}`);
    await expect(main.locator("h1")).toContainText(title);
    await main.locator("a.index-back-link").click();
    await expect(view).toHaveURL(`${origin}/`);
    await expect(lists).toBeVisible();
  }
  complete("Shared with you and Trash open their lists, and each Home link returns");

  // Trash is an address: Back leaves it, Forward returns, a reload keeps it.
  await view.goto(`${origin}/`);
  await lists.getByRole("link", { name: "Trash" }).click();
  await expect(view.locator("main.trash-view")).toBeVisible();
  await view.goBack();
  await expect(view).toHaveURL(`${origin}/`);
  await expect(view.locator("main.trash-view")).toHaveCount(0);
  await view.goForward();
  await expect(view).toHaveURL(`${origin}/trash`);
  await view.reload();
  await expect(view.locator("main.trash-view")).toBeVisible();
  await expect(main.getByRole("button", { name: "Restore" })).toHaveCount(5);
  complete("Trash survives Back, Forward and a reload");

  // Your Pages keeps its display and grouping.
  for (const [width, scheme] of VIEWS) {
    await view.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    await view.emulateMedia({ colorScheme: scheme });
    await view.goto(`${origin}/?show=owned`);
    await view.getByRole("button", { name: "By Project" }).click();
    await expect(main).toContainText("Loose Pages");
    await expect(main).toContainText("Harvest Supper");
    await expect(main).not.toContainText("Your items");
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow: by Project ${width}`);
    await capture(view, `your-pages-by-project-many-${width}-${scheme}`);
    await view
      .getByRole("group", { name: "Display" })
      .getByRole("button", { name: "List" })
      .click();
    await expect(main).toContainText("Loose Pages");
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow: list ${width}`);
    await capture(view, `your-pages-list-many-${width}-${scheme}`);
    await view
      .getByRole("group", { name: "Display" })
      .getByRole("button", { name: "Grid" })
      .click();
    await view.getByRole("button", { name: "By Project" }).click();

    // A `project` in the library's search lands on that Project's listing.
    await view.goto(`${origin}/?project=${projects[0]}`);
    await expect(view).toHaveURL(projectListingAddress(origin, projects[0]));
    await head("Harvest Supper");
    await expect(main.locator(".library-project-banner")).toContainText("Harvest Supper");
    await expect(main).toContainText("Harvest Supper: Plan");
    await expect(main).not.toContainText("Footpath Survey: Plan");
    await view.waitForLoadState("networkidle");
    assert.ok(await noSidewaysScroll(view), `no sideways overflow: Project filter ${width}`);
    await capture(view, `project-filter-many-${width}-${scheme}`);

    // An address that names nothing.
    await view.goto(`${origin}/p/not-a-page`);
    await expect(view).toHaveURL(`${origin}/`);
    await expect(view.getByRole("alert")).toContainText("This Page link is not valid.");
    await expect(lists).toBeVisible();
    await view.waitForLoadState("networkidle");
    await capture(view, `unknown-address-many-${width}-${scheme}`);
  }
  for (const project of projects) {
    await expect(view.locator(`main.library-home a[href="/project/${project}"]`)).toHaveCount(1);
  }
  complete(
    "Your Pages groups by Project and lists; a Project's listing and a bad address still open",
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
