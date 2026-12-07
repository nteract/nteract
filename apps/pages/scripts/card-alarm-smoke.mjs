// A Page's JSON card from its alarm, on a real local host (worker/index.ts
// armCardDue, cardDuePass). An agent creates a Mermaid Page in one
// create_page call and nothing touches the Page after: no edit, no read, no
// socket. Creating a Page is no content change, so no flush writes its card;
// the Page's alarm, one content window after the creation, does. page_cards
// reads the bucket and never wakes the Page.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  createStepLogger,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";

const { origin, output } = await smokeEnv({ defaultOutput: "/tmp/pages-card-alarm" });
const report = { completed: [], errors: [] };
const complete = createStepLogger("Card alarm E2E", report);
const browser = await launchSmokeBrowser();

let owner;
try {
  owner = await signInLocal(browser, origin, "dev@localhost", {
    onError: (error) => report.errors.push(`owner: ${error.stack}`),
  });
  const created = await tool(owner, "create_page", {
    title: "Agent diagram",
    markdown: [
      "# Agent pipeline",
      "```mermaid\nflowchart LR\n  Agent[MCP agent] --> Page --> Card[Grid card]\n```",
    ].join("\n\n"),
    nonce: crypto.randomUUID(),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const pageId = created.body.page_id;
  const card = async () =>
    (await tool(owner, "page_cards", { page_ids: [pageId] })).body.cards[pageId] ?? null;
  const createdAt = Date.now();
  assert.equal(await card(), null, "creation writes no card at once");
  // The window is CONTENT_ACTIVITY_INTERVAL_MS (60 s).
  await expect
    .poll(async () => (await card())?.rich ?? null, { timeout: 120_000, intervals: [2000] })
    .toBe(true);
  const listed = await card();
  assert.equal(listed.title, "Agent diagram");
  assert.match(listed.card_hash, /^[0-9a-f]{64}$/);
  report.seconds = Math.round((Date.now() - createdAt) / 1000);
  assert.ok(report.seconds >= 50, `the card waited for the window (${report.seconds} s)`);
  complete(`A Page created in one call got its card from its alarm (${report.seconds} s)`);
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.errors.push(error.message);
  throw error;
} finally {
  await browser.close();
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
}
