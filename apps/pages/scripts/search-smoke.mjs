// Body-text search on a real local host, over HTTP with fixture API keys:
// Page hosts push into their readers' Catalog indexes (Durable Object SQL,
// `transactionSync`), and search_pages reads them back through the gateway.
//
// - The owner creates a Page and edits it; search_pages finds the edited
//   word and a title word. The first content change after a quiet window
//   flushes at once, and the search push runs beside that flush, so each
//   check polls to a deadline instead of sleeping.
// - Sharing with a second account makes the Page a `shared` result there;
//   removing that account takes it away. Trash takes it from the owner's
//   results and restore brings it back.
// - Backfill: the harness restarts celld with the search gate off, the owner
//   creates two Pages, and the harness restarts it with the gate on. The
//   first search reports them pending and arms the Catalog's alarm; the
//   alarm's pass asks their hosts to sync, and searches find them once
//   `indexing` is null.
//
// Run through `local-sharing-e2e.mjs --search`, which turns the gate on for
// this suite only and restarts celld on request.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const origin = process.env.PAGES_ORIGIN || "http://localhost:9894";
assert.equal(new URL(origin).hostname, "localhost");
assert.equal(new URL(origin).protocol, "http:");
const keyFile = process.env.PAGES_E2E_KEY_FILE;
assert.ok(keyFile, "Run through local-sharing-e2e.mjs --search for fixture API keys");
const keys = JSON.parse(await readFile(keyFile, "utf8"));
const output = process.env.PAGES_SCREENSHOTS || "/tmp/pages-search";
await mkdir(output, { recursive: true });
const report = { completed: [], errors: [], timings: {} };
const complete = (name) => {
  report.completed.push(name);
  console.log(`[Search E2E] ${name}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** How long a check polls before it fails. */
const DEADLINE_MS = 30_000;
const searchLatencies = [];

function restartCelld(vars) {
  return new Promise((resolve, reject) => {
    const listener = (message) => {
      if (message?.type === "celld-restarted") resolve();
      else if (message?.type === "celld-restart-failed") reject(new Error(message.message));
      else return;
      process.off("message", listener);
    };
    process.on("message", listener);
    process.send({ type: "restart-celld", vars });
  });
}

/** One /api/tools call as `who`: `{ status, body }`. */
async function tool(who, operation, args = {}) {
  const started = performance.now();
  const response = await fetch(`${origin}/api/tools`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${keys[who]}`,
      "Content-Type": "application/json",
      "X-Pages-Driver": "Search E2E agent",
    },
    body: JSON.stringify({ operation, arguments: args }),
    signal: AbortSignal.timeout(30000),
  });
  const body = await response.json();
  if (operation === "search_pages" && response.ok)
    searchLatencies.push(performance.now() - started);
  return { status: response.status, body };
}

async function ok(who, operation, args) {
  const answer = await tool(who, operation, args);
  assert.equal(answer.status, 200, `${operation}: ${JSON.stringify(answer.body)}`);
  return answer.body;
}

const search = (who, query) => ok(who, "search_pages", { query });

/** Search as `who` until `test(answer)` holds; returns the answer and how
 * long that took, in ms. */
async function until(label, who, query, test) {
  const started = Date.now();
  for (let answer; ; ) {
    answer = await search(who, query);
    if (test(answer)) return { answer, ms: Date.now() - started };
    if (Date.now() - started >= DEADLINE_MS)
      throw Error(`${label}: never held within ${DEADLINE_MS} ms: ${JSON.stringify(answer)}`);
    await sleep(200);
  }
}
const has = (pageId) => (answer) => answer.results.some((result) => result.page_id === pageId);
const lacks = (pageId) => (answer) => !has(pageId)(answer);

async function create(title, markdown) {
  return (await ok("owner", "create_page", { title, markdown, nonce: crypto.randomUUID() }))
    .page_id;
}

let revision = 0;
async function setRole(pageId, principal, role) {
  const answer = await ok("owner", "manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal,
    role,
    expected_revision: revision,
    nonce: crypto.randomUUID(),
  });
  revision = answer.access?.revision ?? answer.revision ?? revision + 1;
}

try {
  const pageId = await create(
    `Quarterly zephyr review ${Date.now()}`,
    "Opening notes.\n\n## Field notes\n\nThe heron nested by the reservoir.",
  );
  const created = await until("the created body", "owner", "heron", has(pageId));
  report.timings.create_to_searchable_ms = created.ms;
  complete("a created Page is found by a body word");

  const read = await ok("owner", "read_page", { page_id: pageId, comments: "none" });
  const edited = Date.now();
  await ok("owner", "edit_page", {
    page_id: pageId,
    revision: read.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "insert_markdown", markdown: "A kingfisher dove twice." }],
  });
  const { answer: found, ms } = await until("the edited body", "owner", "kingfisher", has(pageId));
  report.timings.edit_to_searchable_ms = Date.now() - edited;
  report.timings.edit_poll_ms = ms;
  const hit = found.results.find((result) => result.page_id === pageId);
  assert.equal(hit.source, "owned");
  const section = hit.sections.find((candidate) =>
    candidate.snippet.text.toLowerCase().includes("kingfisher"),
  );
  assert.ok(section, JSON.stringify(hit));
  assert.ok(
    section.snippet.marks.some(
      ([from, to]) => section.snippet.text.slice(from, to).toLowerCase() === "kingfisher",
    ),
    JSON.stringify(section.snippet),
  );
  assert.equal(section.heading, "Field notes");
  assert.equal(found.indexing, null);
  complete("an edited word is found, with its heading and a marked snippet");
  await until("the title word", "owner", "zephyr", has(pageId));
  complete("a title word is found");

  // The second account's principal, from its own (empty) search.
  const viewer = (await search("viewer", "kingfisher")).principal;
  assert.ok(viewer, "search_pages names the caller's principal");
  await setRole(pageId, viewer, "viewer");
  const shared = await until("the shared Page", "viewer", "heron", has(pageId));
  assert.equal(shared.answer.results.find((result) => result.page_id === pageId).source, "shared");
  report.timings.share_to_searchable_ms = shared.ms;
  complete("a viewer finds a Page shared with them");
  await setRole(pageId, viewer, null);
  await until("the revoked Page", "viewer", "heron", lacks(pageId));
  complete("a revoked viewer no longer finds the Page");

  await ok("owner", "delete_page", { page_id: pageId, nonce: crypto.randomUUID() });
  await until("the trashed Page", "owner", "kingfisher", lacks(pageId));
  complete("a Page in Trash is not found");
  await ok("owner", "restore_page", { page_id: pageId, nonce: crypto.randomUUID() });
  const back = await until("the restored Page", "owner", "kingfisher", has(pageId));
  report.timings.restore_to_searchable_ms = back.ms;
  complete("a restored Page is found again");

  // Backfill: Pages made while the gate is off.
  await restartCelld({ PAGES_SEARCH_INDEX: "false" });
  const off = await tool("owner", "search_pages", { query: "osprey" });
  assert.equal(off.status, 404, JSON.stringify(off.body));
  assert.equal(off.body.code, "search_unavailable");
  const unindexed = [
    await create(`Alpha ledger ${Date.now()}`, "The osprey circles the bay."),
    await create(`Beta ledger ${Date.now()}`, "The osprey dives at noon."),
  ];
  complete("with the gate off, search_pages is unavailable and Pages are created unindexed");
  await restartCelld({ PAGES_SEARCH_INDEX: "1" });
  const first = await search("owner", "osprey");
  assert.ok(first.indexing?.pending >= unindexed.length, JSON.stringify(first));
  const started = Date.now();
  const backfilled = await until(
    "the backfill",
    "owner",
    "osprey",
    (answer) => answer.indexing === null && unindexed.every((id) => has(id)(answer)),
  );
  report.timings.backfill_ms = Date.now() - started;
  assert.deepEqual(
    backfilled.answer.results.map((result) => result.page_id).sort(),
    [...unindexed].sort(),
  );
  complete("after a restart with the gate on, the Catalog's alarm backfills the index");
  // The Page from before still answers, from the index it reached earlier.
  assert.ok(has(pageId)(await search("owner", "kingfisher")));
  complete("Pages indexed before the restart are still found");
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.errors.push(error.message);
  throw error;
} finally {
  const sorted = [...searchLatencies].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  if (sorted.length)
    report.timings.search_ms = {
      count: sorted.length,
      p50: Math.round(at(0.5)),
      p95: Math.round(at(0.95)),
      max: Math.round(sorted.at(-1)),
    };
  console.log(`[Search E2E] timings ${JSON.stringify(report.timings)}`);
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
}
