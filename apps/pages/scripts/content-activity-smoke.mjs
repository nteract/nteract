// Content activity on a real local host. One Page is edited over MCP and
// another by typing in a browser tab, each a few seconds after creation, once
// the request that opened its document has responded: celld drops work
// started in that request's context, and the repository's change events run
// there. list_pages must then report when each Page's content changed.
//
// Each Page is then edited a second time inside its one-minute window, so its
// trailing flush runs at the window's end: after a second MCP edit for the
// agent Page, and for the tab, after its socket closed mid-window. Both Pages
// run at once, so the window costs the suite one minute.
//
// This covers those paths end to end; it doesn't pin how the window's timer
// stays alive. On a local celld the trailing flush still lands with
// ContentActivity's hold on the arming request removed, so the unit test "a
// change observed outside a live request waits for one to run its effects"
// (worker/content-activity.test.mjs) is what pins that hold.
//
// Then comments: another account starts a thread on two of the owner's
// Pages, the owner's agent replies, and the other account answers. The
// threads wait on the owner, so the owner's library counts them in the
// Inbox, which opens a thread on its passage and marks it read, and the
// Comments panel's Next waiting thread opens the other.
//
// Last, the agent's comment queue (list_page_comments without a Page): a
// person's comment from the browser puts its thread there, the agent's reply
// takes it out, and `after` returns only what arrived since.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  createMcpClient,
  createSharer,
  createStepLogger,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
} from "./smoke-harness.ts";

const { origin, output, keys } = await smokeEnv({
  defaultOutput: "/tmp/pages-content-activity",
  requireKeys: true,
  keyHint: "Run through local-sharing-e2e.mjs --content-activity for fixture API keys",
});
const report = { completed: [], errors: [] };
const complete = createStepLogger("Content activity E2E", report);
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// Longer than the creation request's own held work (its title projection and
// the record store's 1 s persistence timer).
const SETTLE_MS = 3000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const callMcp = createMcpClient({ origin, keys, driver: "Content activity E2E agent" });
async function mcp(operation, args = {}, who = "owner") {
  const { isError, body } = await callMcp(who, operation, args);
  assert.notEqual(isError, true, `${operation}: ${JSON.stringify(body)}`);
  return body;
}

async function listed(pageId) {
  for (let cursor; ; ) {
    const page = await mcp("list_pages", { limit: 100, ...(cursor && { cursor }) });
    const item = page.pages.find((entry) => entry.page_id === pageId);
    if (item || !page.next_cursor) return item;
    cursor = page.next_cursor;
  }
}

/** The Page's listed content time once it is at least `after`. */
async function contentTime(label, pageId, after, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (let item; ; ) {
    item = await listed(pageId);
    if (item?.content_updated_at) {
      assert.match(item.content_updated_at, isoTime);
      if (item.content_updated_at >= after) return item.content_updated_at;
    }
    if (Date.now() >= deadline)
      throw Error(
        `${label}: list_pages never reported a content time from ${after}: ${JSON.stringify(item)}`,
      );
    await sleep(250);
  }
}

// Past the one-minute window, plus the flush and listing latency.
const TRAILING_MS = 100_000;

async function create(title) {
  const created = await mcp("create_page", {
    title,
    markdown: "We ship on Friday.",
    nonce: crypto.randomUUID(),
  });
  const item = await listed(created.page_id);
  assert.ok(item, "the new Page is listed");
  assert.equal(item.content_updated_at, null, "creation is not a content change");
  return created.page_id;
}

async function patch(pageId, from, to) {
  const read = await mcp("read_page", { page_id: pageId, comments: "none" });
  await mcp("edit_page", {
    page_id: pageId,
    revision: read.revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "replace_match",
        node_id: read.nodes[0].node_id,
        match_text: from,
        replacement: to,
      },
    ],
  });
}

/** Two MCP edits in one window: the first flushes at once, the second waits
 * for the window's end, held on its own request. */
async function agentEdits(pageId) {
  const before = new Date().toISOString();
  await patch(pageId, "Friday", "Monday");
  const first = await contentTime("edit_page", pageId, before);
  complete("edit_page records a content time list_pages returns");
  const again = new Date().toISOString();
  await patch(pageId, "Monday", "Tuesday");
  assert.equal((await listed(pageId)).content_updated_at, first, "the second edit waits");
  const trailing = await contentTime("a second edit_page", pageId, again, TRAILING_MS);
  complete("a second edit_page in the window flushes at the window's end");
  return trailing;
}

/** Two typed edits in one window, then the tab closes: the trailing flush
 * runs after its socket is gone. */
async function tabEdits(pageId) {
  const context = await signedInTab();
  await tab.goto(`${origin}/p/${pageId}`);
  const content = tab.locator("wg-content");
  await expect(content).toContainText("We ship on Friday.");
  await expect(content).toHaveAttribute("contenteditable", "true");
  // Let the socket's own setup finish, so the edit arrives on a resident one.
  await sleep(SETTLE_MS);
  await content.getByText("We ship on Friday.").click();
  await tab.keyboard.press("End");
  const typed = new Date().toISOString();
  await tab.keyboard.type(" Typed in a tab.");
  await expect(content).toContainText("Typed in a tab.");
  const first = await contentTime("a native edit", pageId, typed);
  complete("typing in a tab records a content time list_pages returns");
  const again = new Date().toISOString();
  await tab.keyboard.type(" Twice.");
  await expect(content).toContainText("Twice.");
  // Long enough for the edit to reach the host over the socket.
  await sleep(SETTLE_MS);
  await context.close();
  tab = undefined;
  assert.equal((await listed(pageId)).content_updated_at, first, "the second edit waits");
  const trailing = await contentTime("typing again, then closing", pageId, again, TRAILING_MS);
  complete("typing again, then closing the tab, flushes at the window's end");
  return trailing;
}

async function signedInTab() {
  browser ??= await launchSmokeBrowser();
  tab = await signInLocal(browser, origin, "dev@localhost", {
    onError: (error) => report.errors.push(error.message),
  });
  await sleep(SETTLE_MS);
  return tab.context();
}

/** The library's Inbox control once its count reads `label`. The Page
 * host pushes after the comment's request, so the library is loaded again
 * until the count arrives. */
async function inboxLink(label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    await tab.goto(origin + "/pages");
    const link = tab.locator("a.library-inbox");
    // The count arrives after the library paints. Wait for its answer before
    // deciding to load again: a reload drops the request in flight.
    try {
      await expect(link).toHaveAttribute("aria-label", label, {
        timeout: Math.max(1_000, Math.min(10_000, deadline - Date.now())),
      });
      return link;
    } catch (error) {
      if (Date.now() >= deadline)
        throw Error(`The Inbox never read ${label}: ${await link.getAttribute("aria-label")}`, {
          cause: error,
        });
    }
  }
}

/** The /inbox row whose text holds `opening`, once its preview shows
 * `reply`. The owner's agent's reply already counts the thread as waiting,
 * so the badge can read 1 before the other account's last reply reaches the
 * owner's Catalog; a row followed then would mark the earlier message. The
 * screen lists once per visit, so /inbox is loaded again until the reply
 * shows. */
async function finalReplyRow(opening, reply, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const row = tab.locator(".inbox-row").filter({ hasText: opening });
    try {
      await expect(row).toContainText(reply, {
        timeout: Math.max(1_000, Math.min(5_000, deadline - Date.now())),
      });
      return row;
    } catch (error) {
      if (Date.now() >= deadline)
        throw Error(`The Inbox row never showed ${reply}: ${await row.allTextContents()}`, {
          cause: error,
        });
      await tab.reload();
    }
  }
}

/** Paragraphs enough to put the last one far below the first screen. */
const FILLER = Array.from(
  { length: 40 },
  (_, index) => `Filler paragraph ${index + 1}, which pushes the passage down the Page.`,
).join("\n\n");

/** Another account comments on `passage`, a paragraph added at the end of
 * the owner's Page, the owner's agent replies, and the other account answers
 * with `reply`: the thread waits on the owner. Returns its thread id. */
async function waitingThread(pageId, alice, { passage, body, reply }) {
  const read = await mcp("read_page", { page_id: pageId, comments: "none" });
  await mcp("edit_page", {
    page_id: pageId,
    revision: read.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "insert_markdown", markdown: `${FILLER}\n\n${passage}` }],
  });
  share ??= createSharer(browser, origin);
  await share("manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal: alice,
    role: "commenter",
    // The Page's first grant.
    expected_revision: 0,
    nonce: crypto.randomUUID(),
  });
  const { nodes, revision } = await mcp(
    "read_page",
    { page_id: pageId, search: [passage], context_nodes: 0 },
    "editor",
  );
  const opened = await mcp(
    "manage_page_comment",
    {
      page_id: pageId,
      action: "add",
      node_id: nodes[0].node_id,
      selected_text: passage,
      revision,
      body,
      nonce: crypto.randomUUID(),
    },
    "editor",
  );
  const thread_id = opened.result.thread_id;
  await mcp("manage_page_comment", {
    page_id: pageId,
    action: "reply",
    thread_id,
    body: "Which day?",
    nonce: crypto.randomUUID(),
  });
  await mcp(
    "manage_page_comment",
    { page_id: pageId, action: "reply", thread_id, body: reply, nonce: crypto.randomUUID() },
    "editor",
  );
  return thread_id;
}

/** The Page shows thread `threadId` in the Comments panel, and its passage
 * is lit as the targeted thread's, near the middle of the viewport. */
async function landsOnPassage(pageId, threadId, opening) {
  await expect(tab).toHaveURL(new RegExp(`/p/${pageId}[^?]*\\?thread=`));
  await expect(tab.locator(".thread-messages")).toContainText(opening);
  const passage = tab.locator(`.comment-passage[data-comment-thread="${threadId}"]`).first();
  await expect(passage).toHaveClass(/comment-passage-active/);
  await expect(passage).toBeInViewport();
  // Centred, not merely brought to an edge: the passage is far down the
  // Page, so landing at the top or the bottom edge fails this.
  await expect
    .poll(async () => {
      const box = await passage.boundingBox();
      const { height } = tab.viewportSize();
      return box ? Math.abs(box.y + box.height / 2 - height / 2) < height / 4 : false;
    })
    .toBe(true);
}

/** Another account comments on two of the owner's Pages, and answers the
 * owner's agent's replies. The owner's library counts both threads, which
 * wait on the owner (a thread the owner never joined is not counted), and
 * /inbox lists them under their Pages' titles. Following the first opens its
 * thread on its Page with the passage in view and marks it read; Next
 * waiting thread then opens the other Page on the second thread's passage,
 * and the count is gone. A cold load of a thread's address lands on its
 * passage too. */
async function checkInbox(pageId, title) {
  await signedInTab();
  const alice = (await mcp("list_pages", { limit: 1 }, "editor")).principal;
  assert.ok(alice);
  const thread_id = await waitingThread(pageId, alice, {
    passage: "The passage the thread is about sits here.",
    body: "Can we ship?",
    reply: "Friday works.",
  });
  const otherPage = await create(`Next waiting ${Date.now()}`);
  const otherThread = await waitingThread(otherPage, alice, {
    passage: "The second passage waits down here.",
    body: "Is the plan ready?",
    reply: "Monday works.",
  });
  const link = await inboxLink("Inbox, 2 waiting on you");
  await tab.screenshot({ path: path.join(output, "library-inbox.png") });
  await link.click();
  await expect(tab).toHaveURL(`${origin}/inbox`);
  await expect(tab.getByRole("heading", { level: 1, name: "Inbox" })).toBeVisible();
  await expect(tab.locator(".inbox-group-heading").filter({ hasText: title })).toHaveCount(1);
  await finalReplyRow("Is the plan ready?", "Monday works.");
  const row = await finalReplyRow("Can we ship?", "Friday works.");
  await tab.screenshot({ path: path.join(output, "inbox.png") });
  const marked = tab.waitForResponse(
    (response) =>
      response.url().endsWith("/api/tools") &&
      (response.request().postData() ?? "").includes('"mark_comment_inbox_read"'),
  );
  await row.click();
  await landsOnPassage(pageId, thread_id, "Can we ship?");
  await tab.screenshot({ path: path.join(output, "inbox-landed.png") });
  const answer = await (await marked).json();
  assert.equal(answer.held, true, "the owner's inbox holds the Page");
  assert.equal(answer.unread.waiting, 1, "the other thread still waits");
  complete("another account's thread reaches the Inbox, opens on its passage and is marked read");

  const next = tab.getByRole("button", { name: /^Next waiting thread, \d+ waiting$/ });
  await expect(next).toBeVisible();
  await tab.screenshot({ path: path.join(output, "next-waiting.png") });
  // Closing the panel takes the control with it; reopening brings it back.
  await tab.getByRole("button", { name: "Close comments" }).click();
  await expect(next).toHaveCount(0);
  await tab.getByRole("button", { name: "Comments", exact: true }).click();
  await expect(next).toBeVisible();
  await tab.setViewportSize({ width: 390, height: 844 });
  await expect(next).toBeVisible();
  await tab.screenshot({ path: path.join(output, "next-waiting-narrow.png") });
  await tab.setViewportSize({ width: 1280, height: 900 });
  const markedNext = tab.waitForResponse(
    (response) =>
      response.url().endsWith("/api/tools") &&
      (response.request().postData() ?? "").includes('"mark_comment_inbox_read"') &&
      (response.request().postData() ?? "").includes(otherThread),
  );
  await next.click();
  await landsOnPassage(otherPage, otherThread, "Is the plan ready?");
  await expect(tab).toHaveURL(new RegExp(`\\?thread=${otherThread}$`));
  await tab.screenshot({ path: path.join(output, "next-landed.png") });
  // Its read mark lands, nothing else waits, and the control goes.
  const nextAnswer = await (await markedNext).json();
  assert.equal(nextAnswer.held, true, "the owner's inbox holds the other Page");
  assert.equal(nextAnswer.unread.waiting, 0);
  assert.equal(nextAnswer.unread.total, 0);
  await expect(next).toHaveCount(0);
  await tab.goto(origin + "/pages");
  await expect(tab.locator("a.library-inbox")).toHaveAttribute("aria-label", "Inbox");
  await expect(tab.locator(".library-inbox-count")).toHaveCount(0);
  complete("Next waiting thread opens the other Page on its passage, and the count reaches zero");

  await tab.goto(`${origin}/p/${pageId}?thread=${thread_id}`);
  await landsOnPassage(pageId, thread_id, "Can we ship?");
  complete("a cold load of a thread's address lands on its passage");
}

/** A tool call from the signed-in tab, as the person: the session cookie
 * names the account and the driver is the browser. */
async function asPerson(operation, args) {
  const { status, body } = await tab.evaluate(
    async ({ operation, args }) => {
      const response = await fetch("/api/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ operation, arguments: args }),
      });
      return { status: response.status, body: await response.json() };
    },
    { operation, args },
  );
  assert.equal(status, 200, `${operation}: ${JSON.stringify(body)}`);
  return body;
}

/** The agent's queue, read again until `done(threads)` holds. The Page host
 * pushes after the comment's request answers, so a row arrives a moment
 * later. */
async function queueUntil(label, args, done, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const queue = await mcp("list_page_comments", args);
    if (done(queue.threads)) return queue;
    if (Date.now() >= deadline)
      throw Error(`${label}: the queue never matched: ${JSON.stringify(queue)}`);
    await sleep(250);
  }
}

/** The owner comments on their Page from the browser. The thread reaches
 * the owner's agent's queue with a link that opens it, the agent's reply
 * takes it out, and a read `after` the cursor the agent kept returns only
 * the person's next thread. */
async function checkCommentQueue(pageId) {
  const { outline } = await mcp("read_page", { page_id: pageId, include_content: false });
  const ask = async (body) =>
    (
      await asPerson("manage_page_comment", {
        page_id: pageId,
        action: "add",
        node_id: outline.entries[0].node_id,
        body,
        nonce: crypto.randomUUID(),
      })
    ).result.thread_id;
  const asked = await ask("Is it ready?");
  const found = await queueUntil("a person's comment", {}, (threads) =>
    threads.some((row) => row.thread_id === asked),
  );
  const row = found.threads.find((entry) => entry.thread_id === asked);
  assert.equal(row.page_id, pageId);
  assert.equal(row.status, "open");
  assert.equal(row.opening, "Is it ready?");
  assert.equal(row.last.author.driver, "Browser");
  assert.ok(row.url.endsWith(`?thread=${encodeURIComponent(asked)}`), row.url);
  assert.equal(Object.hasOwn(row, "unread"), false, "the queue carries no read state");
  complete("a person's comment puts its thread in the agent's queue");

  await mcp("manage_page_comment", {
    page_id: pageId,
    action: "reply",
    thread_id: asked,
    body: "Ready for Friday",
    nonce: crypto.randomUUID(),
  });
  const answered = await queueUntil(
    "the agent's reply",
    {},
    (threads) => !threads.some((entry) => entry.thread_id === asked),
  );
  complete("the agent's reply takes the thread out of its queue");

  const next = await ask("And the launch note?");
  const since = await queueUntil(
    "a read after the kept cursor",
    { after: answered.cursor },
    (threads) => threads.length > 0,
  );
  assert.deepEqual(
    since.threads.map((entry) => entry.thread_id),
    [next],
  );
  complete("a queue read after its cursor returns only the new thread");
}

let browser, tab, share;
try {
  const agentTitle = `Agent edits ${Date.now()}`;
  const agentPage = await create(agentTitle);
  const tabPage = await create(`Tab edits ${Date.now()}`);
  complete("new Pages list no content time");

  await sleep(SETTLE_MS);
  const [agentTime, tabTime] = await Promise.all([agentEdits(agentPage), tabEdits(tabPage)]);
  assert.notEqual(agentTime, tabTime);

  const top = await mcp("list_pages", { sort: "activity", limit: 2 });
  assert.deepEqual(
    top.pages.map((entry) => entry.page_id),
    tabTime > agentTime ? [tabPage, agentPage] : [agentPage, tabPage],
    "the edited Pages lead sort: activity, newest first",
  );
  complete("the edited Pages lead sort: activity");
  await checkInbox(agentPage, agentTitle);
  await checkCommentQueue(tabPage);
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.errors.push(error.message);
  if (tab) await tab.screenshot({ path: path.join(output, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
}
