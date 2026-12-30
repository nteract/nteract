// The schema-feature gate against the local schema-features fixture Worker.
//
// Verifies that sync admission refuses an unknown feature stamp (so a peer
// cannot poison a Page into read-only on this build), that a host-seeded
// future Page stamp makes tool writes return `unsupported_schema_feature` and
// opens the browser read-only with the Reload notice, that a host-seeded
// comments-only future stamp disables commenting while keeping Page editing
// open, that strikethrough/horizontal-rule/math stamp their features, and
// that registration refuses a draft holding a preserved block.
//
//   node scripts/local-sharing-e2e.mjs --schema-features
import { smokeOutput, localSmokeOrigin, launchSmokeBrowser, signIn } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import * as A from "@automerge/automerge";
import { generateAutomergeUrl, interpretAsDocumentId } from "../shared/automerge-url.ts";
import { createPageData, initializePage, orderedBlockIds } from "../model/page.ts";
import { textPath } from "../model/richtext.ts";
import { expect } from "@playwright/test";
import { eventually, plainPeer } from "./plain-peer.mjs";

const origin = localSmokeOrigin(process.env.PAGES_ORIGIN ?? "http://localhost:9894");
const output = await smokeOutput("/tmp/pages-schema-features-browser");
const FUTURE = "e2e-future-feature";
// What every current Page carries: its comments live in their own document.
const CURRENT = ["comments-doc"];
// viewer/SchemaNotice.tsx SCHEMA_UNSUPPORTED.
const SCHEMA_UNSUPPORTED =
  "This Page uses features this version doesn't support. Reload to update.";
const report = { origin, completed: [], errors: [] };
const browser = await launchSmokeBrowser();
let page,
  stage = "sign in";

function checkpoint(name) {
  report.completed.push(name);
  console.log("PASS " + name);
}

async function tool(operation, args = {}) {
  return page.evaluate(
    async ({ operation, args }) => {
      const response = await fetch("/api/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation, arguments: args }),
      });
      return { status: response.status, body: await response.json() };
    },
    { operation, args },
  );
}

async function create(title, markdown) {
  const result = await tool("create_page", {
    title,
    markdown,
    nonce: crypto.randomUUID(),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.page_id;
}

/** A raw sync peer on a Page, admitted with `declared` as its build's schema
 * features (none: the baseline, like a build from before the stamp). */
async function syncPeer(cookie, pageId, declared) {
  const headers = { cookie, origin };
  const discovery = await fetch(`${origin}/api/connect?page=${pageId}`, {
    headers,
  }).then((response) => response.json());
  assert.ok(discovery.documentId, JSON.stringify(discovery));
  const refusals = [];
  const peer = await plainPeer({
    origin,
    pageId,
    cookie,
    discovery,
    features: declared,
    onRefusal: (refusal) => refusals.push(refusal),
  });
  const handle = await peer.repo.find(discovery.documentId);
  return {
    handle,
    refusals,
    async change(fn) {
      handle.change(fn);
      await peer.repo.flush();
      const heads = A.getHeads(handle.doc());
      let last;
      await eventually(async () => {
        const response = await fetch(`${origin}/api/saved?page=${pageId}`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ heads, schema_features: declared }),
        });
        last = { status: response.status, body: await response.json() };
        return response.ok || last.body.code === "schema_unsupported";
      }, 20_000);
      return last;
    },
    close: () => peer.close(),
  };
}

const content = () => page.locator(".page-block wg-content");
const title = () => page.getByRole("textbox", { name: "Page title" });
const notice = () => page.getByRole("alert").filter({ hasText: SCHEMA_UNSUPPORTED });

try {
  page = await signIn(browser, origin, "schema@example.com", {
    onError: (error) => report.errors.push(error.stack ?? error.message),
  });
  const cookie = (await page.context().cookies(origin))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
  checkpoint("local OIDC sign-in");

  stage = "a current Page is editable";
  const baseline = await create("Baseline " + Date.now(), "Plain words.");
  const baselineRead = await tool("read_page", {
    page_id: baseline,
    comments: "none",
  });
  // A new Page's comments live in their own document.
  assert.deepEqual(baselineRead.body.schema_features, CURRENT);
  await page.goto(origin + "/p/" + baseline);
  await expect(content().first()).toBeVisible();
  await expect(title()).toBeEditable();
  await expect(content().first()).toHaveAttribute("contenteditable", "true");
  await expect(notice()).toHaveCount(0);
  checkpoint("a current Page opens editable with no notice");

  stage = "a build from before the comments document is refused";
  const older = await syncPeer(cookie, baseline, []);
  const olderEdit = await older.change((doc) => {
    doc.comments = { stray: { messages: {} } };
  });
  assert.equal(olderEdit.status, 409, JSON.stringify(olderEdit.body));
  assert.equal(olderEdit.body.code, "schema_unsupported");
  await older.close();
  checkpoint("an old tab can't write comments into the Page document");

  stage = "a sync peer cannot stamp an unknown feature onto a Page";
  const future = await create("Future " + Date.now(), "Words from a current build.");
  const beforeAttempt = await tool("read_page", {
    page_id: future,
    comments: "none",
  });
  assert.equal(beforeAttempt.status, 200);
  const attacker = await syncPeer(cookie, future, [...CURRENT, FUTURE]);
  attacker.handle.change((doc) => {
    doc.schema = { features: [...CURRENT, FUTURE] };
  });
  await eventually(
    () => attacker.refusals.find((r) => r.correlated && r.code === "unsupported_feature") ?? false,
    15_000,
  );
  await attacker.close();
  const afterAttempt = await tool("read_page", {
    page_id: future,
    comments: "none",
  });
  assert.equal(afterAttempt.status, 200);
  assert.deepEqual(afterAttempt.body.schema_features, CURRENT);
  assert.equal(afterAttempt.body.revision, beforeAttempt.body.revision);
  checkpoint("host admission refuses unknown feature stamps and leaves the Page editable");

  stage = "a host-seeded future Page stamp opens read-only with Reload notice";
  const seeded = await fetch(
    `${origin}/__e2e/stamp-schema?page=${future}&target=page&feature=${FUTURE}`,
    { method: "POST" },
  );
  assert.equal(seeded.status, 200, await seeded.text());
  const futureRead = await tool("read_page", {
    page_id: future,
    comments: "none",
  });
  assert.equal(futureRead.status, 200);
  assert.deepEqual(futureRead.body.schema_features, [...CURRENT, FUTURE]);
  const refused = await tool("edit_page", {
    page_id: future,
    revision: futureRead.body.revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "replace_match",
        node_id: futureRead.body.outline.entries[0].node_id,
        match_text: "current",
        replacement: "older",
      },
    ],
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "unsupported_schema_feature");
  assert.deepEqual(refused.body.unsupported_features, [FUTURE]);
  await page.goto(origin + "/p/" + future);
  await expect(content().first()).toBeVisible();
  await expect(notice()).toBeVisible();
  await expect(notice().getByRole("button", { name: "Reload" })).toBeEnabled();
  await expect(title()).not.toBeEditable();
  await expect(content().first()).toHaveAttribute("contenteditable", "false");
  await expect(
    page.getByRole("button", { name: "Comment on this block", exact: true }),
  ).toHaveCount(0);
  await page.screenshot({ path: output + "/read-only.png", fullPage: true });
  await content().first().click();
  await page.keyboard.type("local edit");
  await title().click({ force: true });
  await page.keyboard.type(" renamed");
  await page.waitForTimeout(1500);
  const afterReadOnly = await tool("read_page", { page_id: future, comments: "none" });
  assert.deepEqual(afterReadOnly.body.revision, futureRead.body.revision);
  assert.equal(afterReadOnly.body.blocks[0].markdown, "Words from a current build.");
  await Promise.all([
    page.waitForEvent("load", { timeout: 30_000 }),
    notice().getByRole("button", { name: "Reload" }).click(),
  ]);
  await expect(content().first()).toBeVisible();
  await expect(notice()).toBeVisible();
  checkpoint("host-seeded future Page opens read-only, blocks edits, and reloads cleanly");

  stage = "a comments-only future stamp disables commenting while keeping Page editing open";
  const commentsOnly = await create("Comments Gate " + Date.now(), "Body stays editable.");
  const seededComments = await fetch(
    `${origin}/__e2e/stamp-schema?page=${commentsOnly}&target=comments&feature=e2e-future-comment`,
    { method: "POST" },
  );
  assert.equal(seededComments.status, 200, await seededComments.text());
  await page.goto(origin + "/p/" + commentsOnly);
  await expect(content().first()).toBeVisible();
  await expect(notice()).toBeVisible();
  await expect(title()).toBeEditable();
  await expect(content().first()).toHaveAttribute("contenteditable", "true");
  await expect(
    page.getByRole("button", { name: "Comment on this block", exact: true }),
  ).toHaveCount(0);
  checkpoint("comments-only future stamp disables commenting while keeping Page body editable");

  stage = "strikethrough and rules stamp their features";
  const struck = await create("Struck " + Date.now(), "Old ~~plan~~.\n\n---\n\nNew plan.");
  const struckRead = await tool("read_page", {
    page_id: struck,
    comments: "none",
  });
  assert.deepEqual(struckRead.body.schema_features, [...CURRENT, "horizontal-rule", "strike"]);
  assert.equal(struckRead.body.blocks[0].markdown, "Old ~~plan~~.\n\n---\n\nNew plan.");
  const baselinePeer = await syncPeer(cookie, struck, CURRENT);
  const baselineEdit = await baselinePeer.change((doc) => {
    doc.title = "Should not land";
  });
  assert.equal(baselineEdit.status, 409, JSON.stringify(baselineEdit.body));
  assert.equal(baselineEdit.body.code, "schema_unsupported");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await baselinePeer.close();
  const afterStale = await tool("read_page", {
    page_id: struck,
    comments: "none",
  });
  assert.equal(afterStale.body.revision, struckRead.body.revision);
  const currentPeer = await syncPeer(cookie, struck, [...CURRENT, "horizontal-rule", "strike"]);
  const currentEdit = await currentPeer.change((doc) => {
    doc.title = "Accepted current edit";
  });
  assert.equal(currentEdit.status, 200, JSON.stringify(currentEdit.body));
  await currentPeer.close();
  const afterCurrent = await tool("read_page", {
    page_id: struck,
    comments: "none",
  });
  assert.notEqual(afterCurrent.body.revision, struckRead.body.revision);
  assert.equal(afterCurrent.body.title, "Accepted current edit");
  await page.goto(origin + "/p/" + struck);
  await expect(content().first().locator("s")).toHaveText("plan");
  await expect(content().first().locator("hr")).toHaveCount(1);
  await expect(notice()).toHaveCount(0);
  await expect(content().first()).toHaveAttribute("contenteditable", "true");
  checkpoint("strike and horizontal-rule stamp; baseline peer is refused and current peer lands");

  stage = "agent Markdown with math stamps its feature and round-trips";
  const formula = "Area: $\\pi r^2$ and `$kept$`. It costs $5 and $10.";
  const mathPage = await create("Math " + Date.now(), formula);
  const mathRead = await tool("read_page", { page_id: mathPage, comments: "none" });
  assert.deepEqual(mathRead.body.schema_features, [...CURRENT, "latex-math"]);
  await page.goto(origin + "/p/" + mathPage);
  await expect(content().first().locator(".pages-equation math")).toHaveCount(1);
  await expect(content().first().locator(".pages-equation annotation")).toHaveText("\\pi r^2");
  await expect(content().first().locator("code")).toHaveText("$kept$");
  await expect(content().first()).toContainText("It costs $5 and $10.");
  assert.ok(mathRead.body.blocks[0].markdown.includes("$\\pi r^2$"));
  checkpoint(stage);

  stage = "registration refuses a draft holding a preserved block";
  const draftId = crypto.randomUUID();
  const draftTitle = "Draft " + Date.now();
  let draft = A.change(A.from(createPageData({ pageId: draftId, title: draftTitle })), (doc) =>
    initializePage(doc, ""),
  );
  const draftBlock = orderedBlockIds(draft)[0];
  // The `pages-opaque` marker a protocol 1 viewer could write.
  draft = A.change(draft, (doc) =>
    A.splitBlock(doc, textPath(draftBlock), 0, {
      type: new A.ImmutableString("pages-opaque"),
      parents: [],
      attrs: { source: new A.ImmutableString("Keep ~~drop~~. The value is $x$.") },
      isEmbed: false,
    }),
  );
  await tool("list_pages", {});
  const session = await page.evaluate(() =>
    fetch("/api/auth/session").then((response) => response.json()),
  );
  const registered = await page.evaluate(
    (body) =>
      fetch("/api/pages/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then(async (response) => ({
        status: response.status,
        body: await response.json(),
      })),
    {
      expected_principal: session.identity.principal,
      page_id: draftId,
      document_id: interpretAsDocumentId(generateAutomergeUrl()),
      initial_snapshot_base64: Buffer.from(A.save(draft)).toString("base64"),
      title: draftTitle,
      nonce: crypto.randomUUID(),
    },
  );
  assert.equal(registered.status, 400, JSON.stringify(registered.body));
  const unregistered = await tool("read_page", { page_id: draftId, comments: "none" });
  assert.notEqual(unregistered.status, 200, JSON.stringify(unregistered.body));
  checkpoint("registration refuses a preserved block and registers nothing");

  stage = "navigating back to the current Page";
  await page.goto(origin + "/p/" + baseline);
  await expect(content().first()).toBeVisible();
  await expect(notice()).toHaveCount(0);
  await expect(title()).toBeEditable();
  checkpoint("the gate is per Page");

  assert.deepEqual(report.errors, []);
  report.result = "pass";
  report.cleaned = true;
} catch (error) {
  report.result = "fail";
  report.stage = stage;
  report.failure = String(error.stack ?? error);
  if (page) {
    await page.screenshot({ path: output + "/failure.png", fullPage: true }).catch(() => {});
    await writeFile(output + "/failure.html", await page.content()).catch(() => {});
  }
  console.error("FAIL " + stage + "\n" + report.failure);
  process.exitCode = 1;
} finally {
  await writeFile(output + "/report.json", JSON.stringify(report, null, 2) + "\n");
  await browser.close();
}
