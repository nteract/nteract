// Floating Table of Contents, clickable header presence avatars, and Follow
// Mode in a real browser against a local host.
//
//   PAGES_ORIGIN=http://localhost:9894 node scripts/outline-follow-smoke.mjs
import { smokeOutput, localSmokeOrigin, launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN || "http://localhost:9894");
const output = await smokeOutput("/tmp/pages-outline-follow");
const browser = await launchSmokeBrowser();
const errors = [];
const completed = [];
const screenshots = [];

const SAMPLE_IMAGE = await readFile(
  new URL("../viewer/empty-states/comments.webp", import.meta.url),
);

const checkpoint = (name) => {
  completed.push(name);
  console.log("PASS " + name);
};

async function shot(page, name) {
  const file = `${output}/${name}.png`;
  await page.screenshot({ path: file });
  screenshots.push(file);
}

async function signIn(viewport = { width: 1600, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/api/auth/login`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".account-actions")).toBeVisible({ timeout: 30000 });
  return { context, page };
}

async function tool(page, operation, args = {}, driver = undefined) {
  const headers = { Origin: origin };
  if (driver) headers["X-Pages-Driver"] = driver;
  const response = await page.request.post(`${origin}/api/tools`, {
    headers,
    data: { operation, arguments: args },
  });
  assert.ok(response.ok(), `${operation}: ${response.status()} ${await response.text()}`);
  return response.json();
}

async function setTheme(page, mode) {
  const account = page.locator(".account-actions");
  if (!(await account.evaluate((el) => el.open))) await account.locator("summary").click();
  await account
    .getByRole("button", { name: mode === "dark" ? "Dark" : "Light", exact: true })
    .click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
  await account.locator("summary").click();
}

const filler = (label, n) =>
  Array.from(
    { length: n },
    (_, i) =>
      `${label} detail paragraph ${i + 1}: collaborative Automerge documents keep headings, diagrams, and live presence synchronized across browsers and agents.`,
  ).join("\n\n");

async function checkLongOutline(page) {
  const { page_id } = await tool(page, "create_page", {
    title: "Long outline",
    markdown: Array.from(
      { length: 60 },
      (_, i) => `## Section ${i + 1}\n\n${filler("Notes", 2)}`,
    ).join("\n\n"),
    nonce: `long-outline-${crypto.randomUUID()}`,
  });
  await page.setViewportSize({ width: 1728, height: 700 });
  await page.goto(`${origin}/p/${page_id}#section-48`);
  const outline = page.getByTestId("page-outline");
  const list = outline.locator(".page-outline-list");
  const active = list.locator('[aria-current="location"]');
  const expectSection = async (number) => {
    await expect(active).toHaveText(`Section ${number}`, { timeout: 15000 });
    await expect(active).toBeInViewport({ ratio: 1 });
  };
  const heading = (number) => page.locator("wg-content h2").nth(number - 1);
  const scrollToSection = (number) =>
    heading(number).evaluate((heading) => {
      window.scrollBy({ top: heading.getBoundingClientRect().top - 100, behavior: "instant" });
      return window.scrollY;
    });

  await expectSection(48);
  await shot(page, "long-outline-deep-link");
  const top = await scrollToSection(4);
  await expectSection(4);
  assert.equal(
    await page.evaluate(() => window.scrollY),
    top,
    "revealing a row leaves the Page in place",
  );

  // Browsing elsewhere in the outline should stick until the section changes.
  await list.evaluate((ul) => {
    ul.scrollTop = ul.scrollHeight;
  });
  await page.evaluate(() => window.scrollBy(0, 10));
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await expect(active).toHaveText("Section 4");
  await expect(active).not.toBeInViewport();
  await scrollToSection(30);
  await expectSection(30);
  const listTop = await list.evaluate((ul) => ul.scrollTop);
  await scrollToSection(31);
  await expectSection(31);
  assert.equal(await list.evaluate((ul) => ul.scrollTop), listTop, "a visible row stays put");

  // Enter a different section with the caret while its outline row is offscreen.
  await list.evaluate((ul) => {
    ul.scrollTop = 0;
  });
  await heading(32).click();
  await expectSection(32);
  await expect(page.locator("wg-content:focus")).toHaveCount(1);

  // The current section can change while the narrow layout hides the list.
  await page.setViewportSize({ width: 1280, height: 700 });
  await expect(outline).toBeHidden();
  await scrollToSection(6);
  await expect(active).toHaveText("Section 6");
  await page.setViewportSize({ width: 1728, height: 700 });
  await expectSection(6);

  // A collaborator can move the same active heading below the fold without
  // resizing the list. At scrollTop 0 the browser won't anchor the list for us.
  await scrollToSection(17);
  await heading(17).click();
  await list.evaluate((ul) => {
    ul.scrollTop = 0;
  });
  await expectSection(17);
  const { revision } = await tool(page, "read_page", { page_id, include_content: false });
  await tool(page, "edit_page", {
    page_id,
    revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "insert_markdown",
        after_node_id: null,
        markdown: Array.from({ length: 8 }, (_, i) => `## Preface ${i + 1}`).join("\n\n"),
      },
    ],
  });
  await expect(list).toContainText("Preface 8");
  await expectSection(17);
  checkpoint(
    "long outline follows deep links and section changes without overriding manual scrolling",
  );
}

let owner, peer;
try {
  owner = await signIn();
  peer = await signIn();

  // 1. Create a rich Page with multiple headings, a Mermaid flowchart, and an uploaded PNG image.
  const created = await tool(owner.page, "create_page", {
    title: "TOC & Follow Mode Live QA",
    markdown: [
      "## Executive Summary",
      filler("Summary", 4),
      [
        "```mermaid",
        "flowchart LR",
        "  A[Staging] --> B[Prod Launch]",
        "  B --> C[Auto TOC & Follow]",
        "  C --> D[Kilo Cloud]",
        "```",
      ].join("\n"),
      "## Architecture & Presence",
      filler("Architecture", 5),
      "### Visual Thumbnails",
      "Below is an uploaded screenshot asset projected into the left outline.",
      "## Launch Checklist",
      filler("Checklist", 6),
      "Final launch target marker for follow verification.",
    ].join("\n\n"),
    nonce: `toc-create-${crypto.randomUUID()}`,
  });
  const pageId = created.page_id;

  // Upload a real WebP image asset directly with the browser session and insert it into the Page.
  const putResp = await owner.context.request.post(`${origin}/api/pages/${pageId}/assets`, {
    headers: { Origin: origin, "Content-Type": "image/webp" },
    data: SAMPLE_IMAGE,
  });
  assert.ok(putResp.ok(), `upload image failed: ${putResp.status()} ${await putResp.text()}`);
  const upload = await putResp.json();

  const readBeforeImg = await tool(owner.page, "read_page", { page_id: pageId });
  const visualHeading = readBeforeImg.outline.entries.find(
    (entry) => entry.heading === "Visual Thumbnails",
  );
  assert.ok(visualHeading, "Visual Thumbnails heading exists");

  await tool(owner.page, "edit_page", {
    page_id: pageId,
    revision: readBeforeImg.revision,
    nonce: `toc-img-${crypto.randomUUID()}`,
    operations: [
      {
        op: "insert_image",
        asset_id: upload.asset_id,
        alt: "Desktop chrome preview",
        after_node_id: visualHeading.node_id,
      },
    ],
  });

  // Open Page in owner first and wait for live sync before peer joins so
  // identity-profiles broadcast arrives on an attached session handle.
  await owner.page.goto(`${origin}/p/${pageId}`);
  await expect(owner.page.locator(".wordgard-diagram svg.pele")).toBeVisible({
    timeout: 20000,
  });
  await expect(owner.page.locator("wg-content img")).toBeVisible({ timeout: 20000 });
  await peer.page.goto(`${origin}/p/${pageId}`);
  await expect(peer.page.locator(".wordgard-diagram svg.pele")).toBeVisible({
    timeout: 20000,
  });
  checkpoint("rich Page with headings, Mermaid diagram, and image loads");

  // 2. Verify floating left outline projects headings as native #anchor links.
  const outline = owner.page.getByTestId("page-outline");
  await expect(outline).toBeVisible();
  await expect(outline.locator("a.page-outline-link")).toHaveCount(4);
  checkpoint("floating outline projects headings as native #anchor links");

  // 3. Pair with Browser B (peer) AND live Claude Code, Kilo, and Gemini agents.
  const peerContent = peer.page.locator(".page-block wg-content").first();
  await expect(peerContent).toContainText("Final launch target marker", { timeout: 20000 });
  const movePeerToPhrase = async (phrase) => {
    await peerContent.focus();
    await peerContent.evaluate((element, needle) => {
      const editor = element.closest(".wordgard-document").wg;
      const doc = editor.state.doc;
      let pos = 0;
      let target = null;
      for (const node of doc.content) {
        const text = typeof node.text === "string" ? node.text : String(node.toString?.() ?? "");
        if (node.type.name === "Paragraph" && text.includes(needle)) {
          target = pos + 1 + Math.min(6, Math.max(0, node.length - 2));
          break;
        }
        pos += node.length;
      }
      if (target === null) throw new Error(`no Paragraph containing "${needle}"`);
      editor.dispatch({ selection: { anchor: target } });
    }, phrase);
    await peer.page.keyboard.press("ArrowRight");
  };
  await movePeerToPhrase("Summary detail paragraph 1");
  await expect(owner.page.locator(".peer-caret").first()).toBeVisible({ timeout: 15000 });

  const readForAgents = await tool(owner.page, "read_page", {
    page_id: pageId,
    search: ["Architecture", "Launch Checklist"],
    context_nodes: 0,
  });
  const archNode = readForAgents.outline?.entries?.find(
    (e) => e.heading === "Architecture & Presence",
  )?.node_id;
  const launchNode = readForAgents.outline?.entries?.find(
    (e) => e.heading === "Launch Checklist",
  )?.node_id;
  await tool(
    owner.page,
    "report_page_progress",
    {
      page_id: pageId,
      message: "Reviewing architecture section",
      targets: archNode ? [{ node_id: archNode, match_text: "Architecture" }] : [],
      revision: readForAgents.revision,
    },
    "Claude Code",
  );
  await tool(
    owner.page,
    "report_page_progress",
    {
      page_id: pageId,
      message: "Updating launch checklist",
      targets: launchNode ? [{ node_id: launchNode, match_text: "Launch Checklist" }] : [],
      revision: readForAgents.revision,
    },
    "Kilo",
  );
  await tool(
    owner.page,
    "report_page_progress",
    {
      page_id: pageId,
      message: "Checking visual thumbnails",
      targets: archNode ? [{ node_id: archNode, match_text: "Architecture" }] : [],
      revision: readForAgents.revision,
    },
    "Gemini CLI",
  );

  // Verify clickable presence avatars in header (browser peer + Claude + Kilo + Gemini).
  const peerAvatar = owner.page
    .locator('.page-activity button.presence-avatar[data-presence-key^="peer:"]')
    .first();
  await expect(peerAvatar).toBeVisible({ timeout: 15000 });
  await expect(owner.page.locator(".page-activity button.presence-avatar.is-agent")).toHaveCount(
    3,
    {
      timeout: 15000,
    },
  );
  // Verify presence pips (including agent marks) appear inside the TOC outline.
  await expect(outline.locator(".page-outline-pip").first()).toBeVisible({ timeout: 15000 });
  checkpoint(
    "clickable header avatars and TOC presence pips appear for peer and Claude/Kilo/Gemini agents",
  );

  // Go to beside the outline does not repeat it. Where the outline has no
  // room, Go to shows it: the reader's section and who is under each heading.
  const goToField = owner.page.getByRole("button", { name: /^Go to, / });
  const goTo = owner.page.getByRole("dialog", { name: "Go to" });
  const goToOutline = goTo.getByRole("group", { name: "Outline" });
  await goToField.click();
  await expect(goTo.getByRole("combobox")).toBeFocused();
  await expect(goToOutline).toHaveCount(0);
  await owner.page.keyboard.press("Escape");
  await expect(goTo).toHaveCount(0);
  const wide = owner.page.viewportSize();
  await owner.page.setViewportSize({ width: 1200, height: wide.height });
  await expect(outline).toBeHidden();
  await goToField.click();
  await expect(goToOutline.getByRole("option")).toHaveCount(4);
  await expect(goToOutline.locator('[aria-current="location"]')).toHaveCount(1);
  await expect(goToOutline.locator(".page-outline-pip").first()).toBeVisible({ timeout: 15000 });
  await expect(goToOutline.getByRole("button")).toHaveCount(0);
  await shot(owner.page, "go-to-outline-1200");
  await owner.page.keyboard.press("Escape");
  await expect(goTo).toHaveCount(0);
  await owner.page.setViewportSize(wide);
  await expect(outline).toBeVisible();
  checkpoint(
    "Go to shows the outline, the reader's section and presence only where the Page does not",
  );

  // 4. Click peer's avatar to activate Follow Mode (highlighted avatar ring,
  // no floating banner), then move peer to a distant heading inside the SAME
  // block and verify Follow Mode scrolls to follow them.
  await peerAvatar.click();
  await expect(peerAvatar).toHaveAttribute("aria-pressed", "true");
  await owner.page.mouse.move(800, 400);
  await owner.page.waitForTimeout(220);
  await shot(owner.page, "outline-pinned-light-1600");

  const scrollBefore = await owner.page.evaluate(() => window.scrollY);
  await movePeerToPhrase("Final launch target marker");
  await expect
    .poll(() => owner.page.evaluate(() => window.scrollY), { timeout: 10000 })
    .toBeGreaterThan(scrollBefore + 200);
  checkpoint("Follow Mode tracks and scrolls across distant headings within the same block");

  // Click peer's avatar again to stop Follow Mode and scroll back to top.
  await peerAvatar.click();
  await expect(peerAvatar).toHaveAttribute("aria-pressed", "false");
  await owner.page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  checkpoint("clicking followed avatar again exits Follow Mode cleanly");

  // 5. Clicking a heading link updates location.hash and marks that heading active.
  const visualLink = outline.locator("a.page-outline-link", { hasText: "Visual Thumbnails" });
  await visualLink.click();
  await expect(owner.page).toHaveURL(/#visual-thumbnails$/);
  await expect(visualLink).toHaveAttribute("aria-current", "location");
  await owner.page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  checkpoint("clicking TOC heading link updates URL #anchor and active state");

  // 6. Dark mode verification.
  await setTheme(owner.page, "dark");
  await owner.page.mouse.move(800, 400);
  await owner.page.waitForTimeout(220);
  await shot(owner.page, "outline-dark-1600");
  await setTheme(owner.page, "light");

  // 7. Narrower viewport (1280px) hides the floating outline cleanly without overlapping prose.
  await owner.page.setViewportSize({ width: 1280, height: 800 });
  await expect(outline).toBeHidden();
  await shot(owner.page, "outline-narrow-1280");
  checkpoint("narrower viewport hides outline cleanly without overlapping prose");

  await checkLongOutline(owner.page);
  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
  console.log(JSON.stringify({ pageId, completed, screenshots }, null, 2));
} catch (error) {
  if (owner?.page) await shot(owner.page, "failure-owner").catch(() => {});
  if (errors.length) console.error("Page errors:", errors);
  throw error;
} finally {
  await owner?.context?.close().catch(() => {});
  await peer?.context?.close().catch(() => {});
  await browser.close().catch(() => {});
}
