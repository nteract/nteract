// Card picture backfill on a real local host (viewer/card-backfill.ts,
// docs/adr/pages-card-picture-backfill.md). An agent creates a Mermaid Page
// over MCP and edits it, and its owner never opens it. Once the host lists its JSON card as
// rich with no picture, the owner's grid opens the Page in the background,
// draws both themes and uploads them. The library records the Page as done
// and the next visit uploads nothing.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  createStepLogger,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";

const { origin, output } = await smokeEnv({ defaultOutput: "/tmp/pages-card-backfill" });
const shots = process.env.PAGES_CARD_SHOTS || output;
await mkdir(shots, { recursive: true });
const report = { completed: [], errors: [] };
const complete = createStepLogger("Card backfill E2E", report);
const browser = await launchSmokeBrowser();

const card = (page, title) =>
  page
    .locator(".index-card-link")
    .filter({ has: page.locator(`.index-card-title[title="${title}"]`) });
/** The card picture uploads `page` sends from now on. */
const uploads = (page) => {
  const seen = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && /\/card-image\?/.test(request.url()))
      seen.push(request.url());
  });
  return seen;
};

let owner;
try {
  owner = await signInLocal(browser, origin, "dev@localhost", {
    viewport: { width: 1280, height: 900 },
    onError: (error) => report.errors.push(`owner: ${error.stack}`),
  });
  // An agent writes a diagram Page its owner never opens. Its JSON card is
  // rich with no picture, so the owner's grid draws one in the background
  // (viewer/card-backfill.ts) and the host accepts it.
  const AGENT_TITLE = "Agent diagram";
  const agentPage = await tool(owner, "create_page", {
    title: AGENT_TITLE,
    markdown: [
      "# Agent pipeline",
      "```mermaid\nflowchart LR\n  Agent[MCP agent] --> Page --> Card[Grid card]\n```",
    ].join("\n\n"),
    nonce: crypto.randomUUID(),
  });
  assert.equal(agentPage.status, 200, JSON.stringify(agentPage.body));
  const agentId = agentPage.body.page_id;
  // Then edits it, as agents do. Creation is no content change; the edit's
  // flush writes the JSON card.
  const read = await tool(owner, "read_page", {
    page_id: agentId,
    search: ["Agent pipeline"],
    context_nodes: 0,
    comments: "none",
  });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const edited = await tool(owner, "edit_page", {
    page_id: agentId,
    revision: read.body.revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "replace_match",
        node_id: read.body.blocks[0].nodes[0],
        match_text: "Agent pipeline",
        replacement: "Agent card pipeline",
      },
    ],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const agentCard = async () =>
    (await tool(owner, "page_cards", { page_ids: [agentId] })).body.cards[agentId] ?? null;
  // The first change after a quiet window flushes at once.
  await expect
    .poll(
      async () => {
        const listed = await agentCard();
        return listed ? [listed.rich, !!listed.image] : null;
      },
      { timeout: 30000, intervals: [500] },
    )
    .toEqual([true, false]);
  const backfillUploads = uploads(owner);
  await owner.goto(`${origin}/`);
  await expect(card(owner, AGENT_TITLE)).toBeVisible({ timeout: 30000 });
  await expect
    .poll(async () => (await agentCard())?.image?.card_hash ?? null, {
      timeout: 90000,
      intervals: [1000],
    })
    .toMatch(/^[0-9a-f]{64}$/);
  assert.equal(new URL(owner.url()).pathname, "/", "the owner never opened the Page");
  assert.deepEqual(
    backfillUploads.map((url) => new URL(url, origin).searchParams.get("theme")).sort(),
    ["dark", "light"],
  );
  const recorded = await owner.evaluate(
    (agentId) =>
      Object.values(JSON.parse(localStorage.getItem("nteract.pages.card-backfill") ?? "{}"))
        .map((account) => account[agentId])
        .find(Boolean) ?? null,
    agentId,
  );
  assert.equal(recorded?.final, true, JSON.stringify(recorded));
  // The next visit lists the picture.
  await owner.reload();
  await expect(card(owner, AGENT_TITLE).locator("img.page-card-image").first()).toBeVisible({
    timeout: 30000,
  });
  await card(owner, AGENT_TITLE).screenshot({
    path: path.join(shots, "card-backfill-light.png"),
  });
  await owner.waitForTimeout(8000);
  assert.equal(backfillUploads.length, 2, JSON.stringify(backfillUploads));
  complete("The owner's grid drew an agent Page's picture without opening it, once");
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.errors.push(error.message);
  if (owner)
    await owner.screenshot({ path: path.join(output, "failure-owner.png") }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
}
