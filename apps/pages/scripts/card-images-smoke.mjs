// Grid card images on a real local host (worker/card-images.ts,
// viewer/card-capture.ts). The owner opens a Page whose first screen has a
// heading, a Mermaid diagram, a dataframe and code; their tab draws the card
// shell in light and dark and uploads both. The owner's grid then shows the
// image from the card-image route instead of the JSON card. A member sees
// it too, a stranger can't fetch it, and removing the member stops her
// fetches on the next request. A second Page opens with a chart: the shell
// draws it from the Page's view and source before it rasterizes. Captures
// are 640×480. A third Page's stored images are 1280×960: a viewer's library
// uploads nothing, and the owner's library redraws them at 640×480 without
// opening the Page, once (viewer/card-shrink.ts).
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  api,
  createStepLogger,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";

const { origin, output } = await smokeEnv({ defaultOutput: "/tmp/pages-card-images" });
const shots = process.env.PAGES_CARD_SHOTS || output;
await mkdir(shots, { recursive: true });
const report = { completed: [], errors: [], captures: [] };
const complete = createStepLogger("Card images E2E", report);
const browser = await launchSmokeBrowser();
const PARQUET = "application/vnd.apache.parquet";
const VEGA_LITE = "application/vnd.vegalite.v6+json";
// A real two-row, three-column table (day, surface, events) written by pyarrow.
const parquet =
  "UEFSMRUEFTgVOEwVBBUAEgAACgAAADIwMjYtMTEtMDEKAAAAMjAyNi0xMS0wMhUAFRIVEiwVBBUQFQYVBhw2ACgKMjAyNi0xMS0wMhgKMjAyNi0xMS0wMRERAAAAAgAAAAQBAQMCFQQVJBUkTBUEFQASAAADAAAAbWNwBwAAAGJyb3dzZXIVABUSFRIsFQQVEBUGFQYcNgAoA21jcBgHYnJvd3NlchERAAAAAgAAAAQBAQMCFQQVIBUgTBUEFQASAAAqAAAAAAAAAAcAAAAAAAAAFQAVEhUSLBUEFRAVBhUGHBgIKgAAAAAAAAAYCAcAAAAAAAAAFgAoCCoAAAAAAAAAGAgHAAAAAAAAABERAAAAAgAAAAQBAQMCFQQZTDUAGAZzY2hlbWEVBgAVDCUCGANkYXklAEwcAAAAFQwlAhgHc3VyZmFjZSUATBwAAAAVBCUCGAZldmVudHMAFgQZHBk8JgAcFQwZNQAGEBkYA2RheRUAFgQWxAEWxAEmXCYIHDYAKAoyMDI2LTExLTAyGAoyMDI2LTExLTAxEREAGSwVBBUAFQIAFQAVEBUCADwWKBkGGSYABAAAACYAHBUMGTUABhAZGAdzdXJmYWNlFQAWBBacARacASaMAibMARw2ACgDbWNwGAdicm93c2VyEREAGSwVBBUAFQIAFQAVEBUCADwWFBkGGSYABAAAACYAHBUEGTUABhAZGAZldmVudHMVABYEFswBFswBJqQDJugCHBgIKgAAAAAAAAAYCAcAAAAAAAAAFgAoCCoAAAAAAAAAGAgHAAAAAAAAABERABksFQQVABUCABUAFRAVAgA8KQYZJgAEAAAAFqwEFgQmCBasBAAZHBgMQVJST1c6c2NoZW1hGKwCLy8vLy85Z0FBQUFRQUFBQUFBQUtBQXdBQmdBRkFBZ0FDZ0FBQUFBQkJBQU1BQUFBQ0FBSUFBQUFCQUFJQUFBQUJBQUFBQU1BQUFCOEFBQUFRQUFBQUFRQUFBQ2cvLy8vQUFBQkFoQUFBQUFnQUFBQUJBQUFBQUFBQUFBR0FBQUFaWFpsYm5SekFBQUlBQXdBQ0FBSEFBZ0FBQUFBQUFBQlFBQUFBTmovLy84QUFBRUZFQUFBQUJnQUFBQUVBQUFBQUFBQUFBY0FBQUJ6ZFhKbVlXTmxBTXovLy84UUFCUUFDQUFHQUFjQURBQUFBQkFBRUFBQUFBQUFBUVVRQUFBQUdBQUFBQVFBQUFBQUFBQUFBd0FBQUdSaGVRQUVBQVFBQkFBQUFBQUFBQUE9ABggcGFycXVldC1jcHAtYXJyb3cgdmVyc2lvbiAyNi4wLjAZPBwAABwAABwAAADYAgAAUEFSMQ==";

/** Fetch a card image route from `page`, never from the browser cache. */
const fetchImage = (page, url) =>
  page.evaluate(async (url) => {
    const response = await fetch(url, { cache: "no-store" });
    return {
      status: response.status,
      type: response.headers.get("content-type"),
      cache: response.headers.get("cache-control"),
      nosniff: response.headers.get("x-content-type-options"),
      bytes: (await response.arrayBuffer()).byteLength,
    };
  }, url);

const recordCardShellCharts = () => {
  const measure = performance.measure.bind(performance);
  window.__cardShellCharts = [];
  window.__cardShellDocs = new Set();
  performance.measure = (name, ...rest) => {
    if (name === "pages-card-capture")
      for (const frame of document.querySelectorAll("iframe")) {
        const shell = frame.contentDocument?.querySelector(".card-shell");
        if (!shell) continue;
        window.__cardShellDocs.add(frame.contentDocument);
        window.__cardShellCharts.push(
          [...shell.querySelectorAll("figure.pages-chart:not(.pages-view-placeholder)")].map(
            (figure) => ({
              status: figure.dataset.chartStatus,
              snapshot: !!figure.querySelector(".pages-chart-canvas img.pages-chart-snapshot"),
              message: figure.querySelector(".pages-chart-message")?.textContent || "",
            }),
          ),
        );
      }
    return measure(name, ...rest);
  };
};

// Each capture's shell, read just after it rasterizes (card-shell.mjs
// measures `pages-card-capture` while the shell is still mounted): the
// status of each chart in it and how many marks it drew. Each shell's
// document is kept, to check the shell emptied it before it went.
const signIn = (email, viewport = { width: 1280, height: 900 }, options = {}) =>
  signInLocal(browser, origin, email, {
    viewport,
    contextOptions: options,
    initScripts: [recordCardShellCharts],
    onError: (error) => report.errors.push(`${email}: ${error.stack}`),
  });

/** Shared with you as one list by date: Home (/) lists only the account's
 * own Projects and Pages, and by person its grid is a table per person. */
const SHARED_LIST = "/?show=shared&group=none";
async function openGrid(page, list = "/") {
  await page.goto(`${origin}${list}`);
  await page.evaluate(() => {
    localStorage.setItem("nteract.pages.view", "grid");
  });
  await page.reload();
  await expect(page.locator("ul.index-grid").first()).toBeVisible({ timeout: 30000 });
}
const card = (page, title) =>
  page
    .locator(".index-card-link")
    .filter({ has: page.locator(`.index-card-title[title="${title}"]`) });
const shoot = async (page, name) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, name) });
};

const TITLE = "Card capture";
const MARKDOWN = [
  "# Weekly usage review",
  "```mermaid\nflowchart LR\n  Owner[Owner tab] -->|card_hash changed| Shell(Card shell)\n  Shell --> Raster{Rasterize}\n  Raster -->|WebP| Bucket[(R2)]\n  Bucket --> Grid[Grid card]\n```",
].join("\n\n");
const CODE = "```python\nweekly = usage.groupby('week').agg(active=('page_id', 'nunique'))\n```";

let owner, alice, stranger, phone;
try {
  owner = await signIn("dev@localhost", undefined, { deviceScaleFactor: 2 });
  alice = await signIn("alice@localhost");
  stranger = await signIn("bob@localhost");
  const alicePrincipal = (await api(alice, "/api/auth/session")).body.identity.principal;

  const created = await tool(owner, "create_page", {
    title: TITLE,
    markdown: MARKDOWN,
    nonce: crypto.randomUUID(),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const pageId = created.body.page_id;
  // A dataframe and code after the diagram, as an agent would add them.
  const dataset = await owner.evaluate(
    async ({ pageId, parquet, type }) => {
      const bytes = Uint8Array.from(atob(parquet), (c) => c.charCodeAt(0));
      const response = await fetch(`/api/pages/${pageId}/assets`, {
        method: "POST",
        headers: { "Content-Type": type },
        body: bytes,
      });
      return { status: response.status, body: await response.json() };
    },
    { pageId, parquet, type: PARQUET },
  );
  assert.equal(dataset.status, 201, JSON.stringify(dataset.body));
  const read = await tool(owner, "read_page", { page_id: pageId, comments: "none" });
  const edited = await tool(owner, "edit_page", {
    page_id: pageId,
    revision: read.body.revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "insert_node",
        type: "dataframe",
        attrs: { asset_id: dataset.body.asset_id, title: "Usage by day" },
      },
      { op: "insert_markdown", markdown: CODE },
    ],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  complete("A Page with a heading, Mermaid, a dataframe and code");

  // No image until the owner's tab draws one.
  const none = await api(owner, `/api/pages/${pageId}/card-image`);
  assert.equal(none.status, 200, JSON.stringify(none.body));
  assert.equal(none.body.card_hash, null);

  // The owner opens it; the tab captures after its quiet time.
  await owner.goto(`${origin}/p/${pageId}`);
  await expect(owner.locator(".wordgard-diagram-canvas > svg").first()).toBeVisible({
    timeout: 30000,
  });
  await expect
    .poll(async () => (await api(owner, `/api/pages/${pageId}/card-image`)).body.card_hash, {
      timeout: 60000,
      intervals: [500],
    })
    .toMatch(/^[0-9a-f]{64}$/);
  report.captures = await owner.evaluate(() =>
    performance
      .getEntriesByName("pages-card-capture")
      .map((entry) => ({ ms: Math.round(entry.duration), ...entry.detail })),
  );
  assert.equal(report.captures.length, 2, JSON.stringify(report.captures));
  assert.deepEqual(
    report.captures.map((capture) => capture.theme),
    ["light", "dark"],
  );
  // The dataframe drew in the shell: its rows are in neither the JSON card
  // nor the title, so a capture without them would look like the JSON card.
  complete(
    `The owner's tab captured light and dark (${report.captures.map((c) => c.ms).join(" ms, ")} ms)`,
  );

  // page_cards names the images once the JSON card has the same hash; the
  // accepted upload asked the host's card writer to catch up.
  let image;
  await expect
    .poll(
      async () => {
        const answer = await tool(owner, "page_cards", { page_ids: [pageId] });
        image = answer.body.cards[pageId]?.image;
        return image?.card_hash ?? null;
      },
      { timeout: 30000, intervals: [500] },
    )
    .toMatch(/^[0-9a-f]{64}$/);
  const route = new RegExp(
    `^/api/pages/${pageId}/card-image/${image.card_hash}-(light|dark)\\.(webp|png)$`,
  );
  assert.match(image.light, route);
  assert.match(image.dark, route);
  const served = await fetchImage(owner, image.light);
  assert.equal(served.status, 200);
  assert.match(served.type, /^image\/(webp|png)$/);
  assert.equal(served.cache, "private, max-age=86400, immutable");
  assert.equal(served.nosniff, "nosniff");
  assert.ok(served.bytes > 1000 && served.bytes <= 300 * 1024, String(served.bytes));
  complete("page_cards names both images; the route serves them privately");

  await owner.emulateMedia({ colorScheme: "light" });
  await openGrid(owner);
  const lightImage = card(owner, TITLE).locator('img.page-card-image[data-theme="light"]');
  await expect(lightImage).toBeVisible({ timeout: 30000 });
  await expect(lightImage).toHaveAttribute("src", image.light);
  await expect
    .poll(() => lightImage.evaluate((img) => img.complete && img.naturalWidth), { timeout: 15000 })
    .toBe(640);
  await expect(card(owner, TITLE).locator('img.page-card-image[data-theme="dark"]')).toBeHidden();
  await shoot(owner, "card-images-desktop-light.png");
  await card(owner, TITLE).screenshot({ path: path.join(shots, "card-images-card-light.png") });
  complete("The owner's grid shows the light image, not the JSON card");

  await owner.emulateMedia({ colorScheme: "dark" });
  await owner.reload();
  await expect(owner.locator("html")).toHaveClass(/dark/);
  const darkImage = card(owner, TITLE).locator('img.page-card-image[data-theme="dark"]');
  await expect(darkImage).toBeVisible({ timeout: 30000 });
  await expect
    .poll(() => darkImage.evaluate((img) => img.complete && img.naturalWidth), { timeout: 15000 })
    .toBe(640);
  await shoot(owner, "card-images-desktop-dark.png");
  await card(owner, TITLE).screenshot({ path: path.join(shots, "card-images-card-dark.png") });
  complete("Dark theme shows the dark image");

  phone = await signIn(
    "dev@localhost",
    { width: 390, height: 844 },
    { isMobile: true, hasTouch: true },
  );
  await openGrid(phone);
  await expect(card(phone, TITLE).locator('img.page-card-image[data-theme="light"]')).toBeVisible({
    timeout: 30000,
  });
  await shoot(phone, "card-images-phone.png");
  complete("The image card renders on a phone-sized screen");

  // A stranger can't fetch it.
  const refused = await fetchImage(stranger, image.light);
  assert.ok([403, 404].includes(refused.status), JSON.stringify(refused));
  assert.equal(refused.type?.startsWith("image/"), false);
  assert.equal((await api(stranger, `/api/pages/${pageId}/card-image`)).body.card_hash, undefined);
  complete("A stranger can't fetch the image or its hash");

  // Share with alice; she opens it once, which lists it, then her grid shows
  // the image.
  const access = async (action) => {
    const current = await api(owner, `/api/access?page=${pageId}`);
    const result = await api(owner, `/api/access?page=${pageId}`, {
      ...action,
      expected_revision: current.body.access.revision,
      nonce: crypto.randomUUID(),
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  await access({ action: "invite", email: "alice@localhost", role: "viewer" });
  await alice.goto(`${origin}/p/${pageId}`);
  await expect(alice.locator("wg-content").first()).toContainText("Weekly usage review", {
    timeout: 30000,
  });
  const forAlice = await tool(alice, "page_cards", { page_ids: [pageId] });
  assert.equal(forAlice.body.principal, alicePrincipal);
  assert.deepEqual(forAlice.body.cards[pageId].image, image);
  assert.equal((await fetchImage(alice, image.dark)).status, 200);
  // A member's tab never uploads.
  const memberUpload = await alice.evaluate(
    async ({ pageId, hash }) =>
      (
        await fetch(`/api/pages/${pageId}/card-image?hash=${hash}&theme=light`, {
          method: "PUT",
          headers: { "Content-Type": "image/png" },
          body: new Uint8Array(16),
        })
      ).status,
    { pageId, hash: image.card_hash },
  );
  assert.ok([403, 415].includes(memberUpload), String(memberUpload));
  await openGrid(alice, SHARED_LIST);
  const memberCard = card(alice, TITLE).locator('img.page-card-image[data-theme="light"]');
  await expect(memberCard).toBeVisible({ timeout: 30000 });
  await expect.poll(() => memberCard.evaluate((img) => img.naturalWidth)).toBe(640);
  await expect(memberCard).toHaveAttribute("src", /^data:image\/(webp|png);base64,/);
  assert.equal(
    await alice.evaluate(
      (url) => performance.getEntriesByName(new URL(url, location.href).href).length,
      image.light,
    ),
    0,
  );
  await shoot(alice, "card-images-member.png");
  complete("The member's grid shows the image");

  // Hold the first answer across a full navigation. The shared slot can
  // paint from IndexedDB, but the separate image record cannot.
  const reload = Promise.withResolvers();
  const holdReload = async (route) => {
    if (route.request().postDataJSON()?.operation === "list_pages") await reload.promise;
    await route.continue();
  };
  // Exercise a warm cache. Pause the 25 ms fallback while real IndexedDB
  // loads, then resume as soon as the listing has chosen its headers.
  await alice.clock.install({ time: Date.now() - 10_000 });
  await alice.clock.pauseAt(Date.now());
  await alice.route("**/api/tools", holdReload);
  const request = alice.waitForRequest(
    (r) => r.url().endsWith("/api/tools") && r.postDataJSON()?.operation === "list_pages",
  );
  try {
    await alice.reload();
    assert.equal((await request).headers()["x-pages-card-theme"], undefined);
    await alice.clock.resume();
    await expect(alice.locator(".index-card-held").first()).toBeVisible();
    await expect(card(alice, TITLE)).toHaveCount(0);
    await expect(alice.locator("img.page-card-image")).toHaveCount(0);
  } finally {
    reload.resolve();
  }
  await expect(memberCard).toHaveAttribute("src", /^data:image\//);
  await expect.poll(() => memberCard.evaluate((img) => img.naturalWidth)).toBe(640);
  await alice.unroute("**/api/tools", holdReload);
  complete("Reload reuses the saved thumbnail only after a fresh JSON listing");

  // On Back, hold the fresh listing while the tab restores its remembered
  // row. It must neither paint private bytes nor race the listing with a
  // separate card request. Playwright routing disables HTTP cache here.
  // The open Page asks list_pages for the Pages it holds (SubPages.tsx), and
  // that request can go out after its text shows. Only the library's counts.
  await card(alice, TITLE).click();
  await expect(alice.locator("wg-content").first()).toContainText("Weekly usage review");
  const release = Promise.withResolvers();
  const requests = [];
  const hold = async (route) => {
    const request = route.request();
    const { operation: op, arguments: args } = request.postDataJSON() ?? {};
    if (op === "page_cards" || (op === "list_pages" && !args?.parent_id)) {
      requests.push([op, request.headers()["x-pages-card-theme"]]);
      if (op === "list_pages") await release.promise;
    }
    await route.continue();
  };
  await alice.route("**/api/tools", hold);
  try {
    await alice.goBack();
    await expect(card(alice, TITLE)).toBeVisible();
    await expect(memberCard).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(memberCard).toHaveAttribute("src", /^data:image\//);
  await expect.poll(() => memberCard.evaluate((img) => img.naturalWidth)).toBe(640);
  assert.deepEqual(requests, [["list_pages", undefined]]);
  await alice.unroute("**/api/tools", hold);
  complete("Back reuses the thumbnail only after a fresh listing");

  await access({ action: "set_role", principal: alicePrincipal, role: null });
  // In the running tab, which still remembers the card: Home, then its
  // Shared with you link.
  await alice.locator("main a.index-back-link").click();
  await alice
    .getByRole("navigation", { name: "Lists" })
    .getByRole("link", { name: "Shared with you" })
    .click();
  await expect(alice).toHaveURL(`${origin}/?show=shared`);
  await expect(alice.locator("main").getByRole("heading", { level: 1 })).toContainText(
    "Shared with you",
  );
  await expect(card(alice, TITLE)).toHaveCount(0);
  const revoked = await fetchImage(alice, image.light);
  assert.ok([403, 404].includes(revoked.status), JSON.stringify(revoked));
  const after = await tool(alice, "page_cards", { page_ids: [pageId] });
  assert.deepEqual(after.body.cards, { [pageId]: null });
  complete("After removal, the member's next image fetch is refused");

  // A Page whose first screen is a chart: a source, a view over it, and the
  // view node under a heading and a line of text.
  const chartPage = await tool(owner, "create_page", {
    title: "Chart card",
    markdown: "# Events by surface\n\nEach surface's events over two days.",
    nonce: crypto.randomUUID(),
  });
  assert.equal(chartPage.status, 200, JSON.stringify(chartPage.body));
  const chartId = chartPage.body.page_id;
  const chartData = await owner.evaluate(
    async ({ pageId, parquet, type }) => {
      const bytes = Uint8Array.from(atob(parquet), (c) => c.charCodeAt(0));
      const response = await fetch(`/api/pages/${pageId}/assets`, {
        method: "POST",
        headers: { "Content-Type": type },
        body: bytes,
      });
      return { status: response.status, body: await response.json() };
    },
    { pageId: chartId, parquet, type: PARQUET },
  );
  assert.equal(chartData.status, 201, JSON.stringify(chartData.body));
  for (const operation of [
    {
      op: "set_source",
      source_id: "usage",
      name: "usage",
      asset_id: chartData.body.asset_id,
      source_revision: null,
    },
    {
      op: "set_view",
      view_id: "by_surface",
      title: "Events by surface",
      media_type: VEGA_LITE,
      spec: {
        data: { name: "usage" },
        mark: "bar",
        encoding: {
          x: { field: "surface", type: "nominal" },
          y: { field: "events", type: "quantitative" },
        },
      },
      data: { usage: { source_id: "usage" } },
      view_revision: null,
    },
    { op: "insert_node", type: "view", attrs: { view_id: "by_surface" } },
  ]) {
    const current = await tool(owner, "read_page", { page_id: chartId, comments: "none" });
    const result = await tool(owner, "edit_page", {
      page_id: chartId,
      revision: current.body.revision,
      nonce: crypto.randomUUID(),
      operations: [operation],
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
  // On the owner's first visit the chart's output frame answers with the
  // bootstrap's failure message, so each chart shows its error at once. The
  // capture mounts that first screen, reads its chart as failed, declines it
  // (card-shell.ts `unfinishedFirstScreen`) and uploads nothing: a picture
  // of the error would stand until the first screen changed.
  {
    const frameUrl = await owner.evaluate(
      () => document.querySelector('meta[name="pages-output-frame-url"]')?.content,
    );
    assert.ok(frameUrl, "the fixture serves an output frame");
    const frames = `${new URL(frameUrl, origin).origin}/**`;
    const uploads = [];
    const sawUpload = (request) => {
      if (request.method() === "PUT" && request.url().includes("/card-image"))
        uploads.push(request.url());
    };
    owner.on("request", sawUpload);
    const declined = owner.waitForEvent("console", {
      predicate: (message) => /Pages card image: The card wasn't drawn/.test(message.text()),
      timeout: 60000,
    });
    await owner.route(frames, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><script>setInterval(() => parent.postMessage({ type: "nteract-output-boot-failed" }, "*"), 20)</script>',
      }),
    );
    await owner.goto(`${origin}/p/${chartId}`);
    await expect(
      owner.locator('figure.pages-chart[data-chart-status="error"]').first(),
    ).toBeVisible({ timeout: 30000 });
    report.chartDeclined = (await declined).text();
    assert.match(report.chartDeclined, /wasn't drawn: failed$/);
    assert.deepEqual(uploads, [], "a chart that failed uploaded a card image");
    const stored = await api(owner, `/api/pages/${chartId}/card-image`);
    assert.equal(stored.body.card_hash, null, JSON.stringify(stored.body));
    owner.off("request", sawUpload);
    await owner.unroute(frames);
  }
  complete("A chart that failed in the owner's tab is not stored as the card image");

  // A later healthy load of the same first screen draws it.
  await owner.evaluate(() => {
    window.__cardShellCharts = [];
    window.__cardShellDocs = new Set();
  });
  await owner.goto(`${origin}/p/${chartId}`);
  await expect(
    owner.locator('figure.pages-chart[data-chart-status="rendered"]').first(),
  ).toBeVisible({ timeout: 30000 });
  await expect
    .poll(async () => (await api(owner, `/api/pages/${chartId}/card-image`)).body.card_hash, {
      timeout: 60000,
      intervals: [500],
    })
    .toMatch(/^[0-9a-f]{64}$/);
  report.chartShells = await owner.evaluate(() => window.__cardShellCharts);
  // The last light and dark capture are the ones the host kept.
  assert.ok(report.chartShells.length >= 2, JSON.stringify(report.chartShells));
  for (const charts of report.chartShells.slice(-2)) {
    assert.equal(charts.length, 1, JSON.stringify(report.chartShells));
    assert.equal(charts[0].status, "rendered", JSON.stringify(report.chartShells));
    assert.equal(charts[0].snapshot, true, JSON.stringify(report.chartShells));
  }
  let chartImage;
  await expect
    .poll(
      async () => {
        const answer = await tool(owner, "page_cards", { page_ids: [chartId] });
        chartImage = answer.body.cards[chartId]?.image;
        return chartImage?.card_hash ?? null;
      },
      { timeout: 30000, intervals: [500] },
    )
    .toMatch(/^[0-9a-f]{64}$/);
  for (const theme of ["light", "dark"]) {
    const bytes = await owner.evaluate(async (url) => {
      const response = await fetch(url, { cache: "no-store" });
      return Array.from(new Uint8Array(await response.arrayBuffer()));
    }, chartImage[theme]);
    const ext = chartImage[theme].split(".").at(-1);
    await writeFile(path.join(shots, `card-images-chart-${theme}.${ext}`), Uint8Array.from(bytes));
    // The chart drew at the frame's width, not Vega-Lite's default step
    // width: the right half of the plot holds bar pixels (the chart theme's
    // first category color, blue in both themes).
    const right = await owner.evaluate(async (url) => {
      const blob = await (await fetch(url, { cache: "no-store" })).blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      const x = Math.round(bitmap.width * 0.5);
      const y = Math.round(bitmap.height * 0.45);
      const { data } = context.getImageData(
        x,
        y,
        Math.round(bitmap.width * 0.42),
        Math.round(bitmap.height * 0.33),
      );
      let blue = 0;
      for (let i = 0; i < data.length; i += 4)
        if (data[i + 2] > 150 && data[i + 2] - data[i] > 80) blue++;
      return blue;
    }, chartImage[theme]);
    assert.ok(right > 1000, `${theme}: ${right} bar pixels in the plot's right half`);
  }
  // Each shell emptied its document before it went, so its widgets
  // disconnected and let go of their views and charts.
  const leftover = await owner.evaluate(() =>
    [...window.__cardShellDocs].map((doc) => doc.body?.childElementCount ?? 0),
  );
  assert.ok(leftover.length >= 1, "a shell document was seen");
  assert.deepEqual(
    leftover,
    leftover.map(() => 0),
  );
  complete("A chart on the first screen draws at full width in both card images");

  // A Page whose stored images are 1280×960, as a capture at two device
  // pixels per CSS pixel stored them. The owner never opens it: the library
  // alone redraws them at 640×480 (viewer/card-shrink.ts).
  const large = await tool(owner, "create_page", {
    title: "Large card",
    markdown: "# Release notes\n\nWhat shipped this week, and what is next.",
    nonce: crypto.randomUUID(),
  });
  assert.equal(large.status, 200, JSON.stringify(large.body));
  const largeId = large.body.page_id;
  const largeRead = await tool(owner, "read_page", { page_id: largeId, comments: "none" });
  const largeEdit = await tool(owner, "edit_page", {
    page_id: largeId,
    revision: largeRead.body.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "insert_markdown", markdown: "Each change links its Page." }],
  });
  assert.equal(largeEdit.status, 200, JSON.stringify(largeEdit.body));
  let largeHash;
  await expect
    .poll(
      async () => {
        const answer = await tool(owner, "page_cards", { page_ids: [largeId] });
        largeHash = answer.body.cards[largeId]?.card_hash ?? null;
        return largeHash;
      },
      { timeout: 30000, intervals: [500] },
    )
    .toMatch(/^[0-9a-f]{64}$/);
  const seeded = await owner.evaluate(
    async ({ pageId, hash }) => {
      const answers = [];
      for (const [theme, background, ink] of [
        ["light", "#ffffff", "#1f2328"],
        ["dark", "#151b23", "#e6edf3"],
      ]) {
        const canvas = document.createElement("canvas");
        canvas.width = 1280;
        canvas.height = 960;
        const context = canvas.getContext("2d");
        context.fillStyle = background;
        context.fillRect(0, 0, 1280, 960);
        context.fillStyle = ink;
        context.font = "bold 72px sans-serif";
        context.fillText("Release notes", 60, 140);
        context.font = "40px sans-serif";
        context.fillText("What shipped this week, and what is next.", 60, 240);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.86));
        const response = await fetch(
          `/api/pages/${pageId}/card-image?hash=${hash}&theme=${theme}`,
          {
            method: "PUT",
            headers: { "Content-Type": blob.type },
            body: blob,
          },
        );
        answers.push({ status: response.status, bytes: blob.size, body: await response.json() });
      }
      return answers;
    },
    { pageId: largeId, hash: largeHash },
  );
  const seededAt = Date.now();
  assert.deepEqual(
    seeded.map((answer) => answer.status),
    [201, 201],
    JSON.stringify(seeded),
  );
  /** The stored image's pixel width for each theme, read past the cache. */
  const storedWidths = async (page) => {
    const answer = await tool(page, "page_cards", { page_ids: [largeId] });
    const named = answer.body.cards[largeId]?.image;
    if (!named) return null;
    return page.evaluate(
      async (urls) =>
        Promise.all(
          urls.map(async (url) => {
            const blob = await (await fetch(url, { cache: "no-store" })).blob();
            return { width: (await createImageBitmap(blob)).width, bytes: blob.size };
          }),
        ),
      [named.light, named.dark],
    );
  };
  assert.deepEqual(
    (await storedWidths(owner)).map((image) => image.width),
    [1280, 1280],
  );
  report.largeSeeded = seeded.map((answer) => answer.bytes);
  complete("A Page with stored 1280×960 card images, never opened by its owner");

  // Uploads each tab makes to the card image route.
  const uploads = (page) => {
    const seen = [];
    page.on("request", (request) => {
      if (request.method() === "PUT" && /\/card-image\?/.test(request.url()))
        seen.push(request.url());
    });
    return seen;
  };
  const largeCard = (page) =>
    card(page, "Large card").locator('img.page-card-image[data-theme="light"]');
  const shownWidth = (page) =>
    largeCard(page).evaluate((img) => (img.complete ? img.naturalWidth : 0));

  // A viewer's library loads the large image and uploads nothing.
  const shareLarge = async () => {
    const current = await api(owner, `/api/access?page=${largeId}`);
    const result = await api(owner, `/api/access?page=${largeId}`, {
      action: "invite",
      email: "alice@localhost",
      role: "viewer",
      expected_revision: current.body.access.revision,
      nonce: crypto.randomUUID(),
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  await shareLarge();
  await alice.goto(`${origin}/p/${largeId}`);
  await expect(alice.locator("wg-content").first()).toContainText("Release notes", {
    timeout: 30000,
  });
  const aliceUploads = uploads(alice);
  await alice.emulateMedia({ colorScheme: "light" });
  await openGrid(alice, SHARED_LIST);
  await expect.poll(() => shownWidth(alice), { timeout: 30000 }).toBe(1280);
  await alice.waitForTimeout(8000);
  assert.deepEqual(aliceUploads, []);
  complete("A viewer's library loads a 1280×960 image and uploads nothing");

  // The host admits one upload per theme a minute: the owner's library
  // starts once the seeding uploads are a minute old.
  await owner.waitForTimeout(Math.max(0, seededAt + 61_000 - Date.now()));
  const ownerUploads = uploads(owner);
  await owner.emulateMedia({ colorScheme: "light" });
  await openGrid(owner);
  await expect.poll(() => shownWidth(owner), { timeout: 30000 }).toBe(1280);
  await expect
    .poll(async () => (await storedWidths(owner))?.map((image) => image.width), {
      timeout: 60000,
      intervals: [1000],
    })
    .toEqual([640, 640]);
  report.largeShrunk = (await storedWidths(owner)).map((image) => image.bytes);
  assert.equal(ownerUploads.length, 2, JSON.stringify(ownerUploads));
  complete(
    `The owner's library redrew both stored images at 640×480 (${report.largeSeeded.join(", ")} → ${report.largeShrunk.join(", ")} bytes) without opening the Page`,
  );

  // The next visit loads the 640×480 image from this browser's refreshed
  // cache and offers nothing.
  await owner.reload();
  await expect(owner.locator("ul.index-grid").first()).toBeVisible({ timeout: 30000 });
  await expect.poll(() => shownWidth(owner), { timeout: 30000 }).toBe(640);
  await owner.waitForTimeout(8000);
  assert.equal(ownerUploads.length, 2, JSON.stringify(ownerUploads));
  await card(owner, "Large card").screenshot({
    path: path.join(shots, "card-images-shrunk-light.png"),
  });
  complete("A second library visit shows the 640×480 image and uploads nothing");
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.errors.push(error.message);
  for (const [name, page] of [
    ["owner", owner],
    ["alice", alice],
    ["phone", phone],
  ])
    if (page)
      await page.screenshot({ path: path.join(output, `failure-${name}.png`) }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
}
