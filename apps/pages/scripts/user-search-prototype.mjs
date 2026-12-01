// The per-user search index in a real SQLite Durable Object under
// `celld dev`. Records timings; gates on nothing except that
// `transactionSync` works and every route answers.
//
//   node scripts/user-search-prototype.mjs [--scale N] [--repeat R]
//
// A small Worker bundles worker/user-search-index.mjs and
// worker/search-push.mjs into a `SearchCatalog` class, one object per
// account name. This script plays the Page hosts: it plans each push with
// search-push.mjs and sends it to each recipient's object.
//
// Scenario: account A owns every Page, about a third of them in Project P.
// Account B owns nothing, is a member of P, and has every tenth Page outside
// P shared with it directly, so those Pages are in B's own index. B's search
// reads B's object, which asks A's object for P's Pages by passing P's Page
// ids as `pageIds` (the set an owner's Catalog derives from its location
// entries) and sends B's recent activity with the request, so both indexes
// rank with B's activity; no Page object is read. B opens up to
// SEARCH_ACTIVITY_MAX Pages first, so its searches carry a full activity
// list.
//
// The corpus is scripts/search-corpus.mjs's; --scale N replicates it to N
// Pages for A, with distinct ids and titles.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The corpus imports modules that need the tsconfig paths, so the script
// runs itself under tsx.
if (!process.env.PAGES_USER_SEARCH_PROTOTYPE_CHILD) {
  const result = spawnSync(
    path.join(app, "node_modules/.bin/tsx"),
    [
      "--tsconfig",
      path.join(app, "tsconfig.json"),
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
    ],
    {
      cwd: app,
      stdio: "inherit",
      env: { ...process.env, PAGES_USER_SEARCH_PROTOTYPE_CHILD: "1" },
    },
  );
  process.exit(result.status ?? 1);
}

const { loadCorpus } = await import("./search-corpus.mjs");
const { startCelld } = await import("./celld-dev.mjs");
const { nextPushState, planPush, pushRevisions, pushSnapshot, rowsForMissing } =
  await import("../worker/search-push.mjs");
const { SEARCH_ACTIVITY_MAX } = await import("../worker/user-search-index.mjs");
const { SEARCH_BUILDER_VERSION } = await import("../model/search-sections.mjs");
const { SNIPPET_CLOSE, SNIPPET_OPEN } = await import("../worker/search-text.mjs");

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : Number(args[index + 1]);
};
const SCALE = option("--scale", 0);
const REPEAT = option("--repeat", 20);
const OWNER = "A";
const MEMBER = "B";
const pageId = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-${"0".repeat(12)}`;
const DAY = 24 * 60 * 60 * 1000;
// Content times count back from this run's clock, the clock the opens and
// the searches use, so content and personal recency weigh the same on any
// day the script runs.
const BASE_MS = Date.now() - 28 * DAY;
const QUERIES = [
  "automerge",
  "kernel",
  '"page host"',
  '"durable object"',
  "migrat",
  "content_updated_at",
  "page host access",
  "D1",
  "xyzzyplugh",
];
const LIFT_QUERY = "migrat";
const SHOW = ["content_updated_at", '"page host"', "migrat", ""];

const utf8 = (text) => Buffer.byteLength(text ?? "", "utf8");
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const ms = (value) => `${value.toFixed(2)} ms`;
const kib = (bytes) => `${(bytes / 1024).toFixed(0)} KiB`;
const p50p95 = (samples) =>
  `p50 ${ms(percentile(samples, 50))}, p95 ${ms(percentile(samples, 95))}`;
const mark = (snippet) =>
  snippet.replaceAll(SNIPPET_OPEN, "«").replaceAll(SNIPPET_CLOSE, "»").replace(/\s+/g, " ");
const timed = async (fn) => {
  const started = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - started };
};

const WORKER = `
import * as index from ${JSON.stringify(path.join(app, "worker/user-search-index.mjs"))};

const json = (value, status = 200) => Response.json(value, { status });

export class SearchCatalog {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
    index.migrateSearchIndex(this.storage);
    index.migratePageActivity(this.storage);
    // Prototype stand-in for the placement an owner's Catalog derives from
    // its location entries: which of its Pages each of its Projects holds.
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS prototype_placement (page_id TEXT PRIMARY KEY, project_id TEXT NOT NULL)",
    );
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    const body = await request.json();
    try {
      return json(await this.route(pathname, body));
    } catch (error) {
      return json({ error: String(error?.message ?? error), code: error?.code }, error?.code ? 400 : 500);
    }
  }

  async route(pathname, body) {
    const storage = this.storage;
    switch (pathname) {
      case "/push":
        return index.applyPagePush(storage, body.push, { source: body.source });
      case "/remove":
        return index.removePage(storage, body);
      case "/activity":
        index.recordPageActivity(storage, body);
        return { ok: true };
      case "/search":
        return index.searchIndex(storage, body);
      case "/member-search":
        return this.memberSearch(body);
      case "/place":
        storage.sql.exec(
          "INSERT OR REPLACE INTO prototype_placement (page_id, project_id) SELECT value ->> 0, value ->> 1 FROM json_each(?)",
          JSON.stringify(body.placement),
        );
        return { ok: true };
      case "/project-search":
        return this.projectSearch(body);
      case "/pages-to-index":
        return index.pagesToIndex(storage, body.pageIds, body.builderVersion);
      case "/stats":
        return { databaseSize: storage.sql.databaseSize, ...index.indexStats(storage) };
      case "/transaction-check":
        return this.transactionCheck();
    }
    throw new Error("not found: " + pathname);
  }

  /** This account's own index, then each Project owner's index searched once
   * for all of this account's Projects that owner holds, with this account's
   * recent activity, merged. One object per distinct owner, and no Page
   * object. \`withActivity: false\` ranks every index with no activity, for
   * comparison. */
  async memberSearch({ query, projects, limit, sort, withActivity = true }) {
    const owners = new Map();
    for (const { owner, projectId } of projects)
      owners.set(owner, [...(owners.get(owner) ?? []), projectId]);
    const now = Date.now();
    const activity = withActivity ? index.recentPageActivity(this.storage) : [];
    const own = index.searchIndex(this.storage, {
      query,
      limit,
      sort,
      now,
      activity: withActivity ? "own" : [],
    });
    const foreign = await Promise.all(
      [...owners].map(async ([owner, projectIds]) => {
        const response = await this.env.CATALOG.getByName(owner).fetch(
          new Request("https://catalog.internal/project-search", {
            method: "POST",
            body: JSON.stringify({ query, owner, projectIds, limit, sort, activity, now }),
          }),
        );
        const value = await response.json();
        if (!response.ok) throw new Error(owner + ": " + value.error);
        return value;
      }),
    );
    return index.mergeHits([own, ...foreign], { limit, sort });
  }

  /** A member's search of this owner's Projects: the Projects' Page ids from
   * this Catalog's current placement, searched with the member's activity
   * and labelled with asProjectHits. */
  projectSearch({ query, owner, projectIds, limit, sort, activity, now }) {
    const projectOf = new Map(
      this.storage.sql
        .exec(
          "SELECT page_id, project_id FROM prototype_placement WHERE project_id IN (SELECT value FROM json_each(?))",
          JSON.stringify(projectIds),
        )
        .toArray()
        .map((row) => [row.page_id, row.project_id]),
    );
    const hits = index.searchIndex(this.storage, {
      query,
      pageIds: [...projectOf.keys()],
      limit,
      sort,
      activity,
      now,
    });
    return index.asProjectHits(hits, { owner, projectOf });
  }

  /** transactionSync commits a returned block, rolls back a thrown one, and
   * nests. */
  transactionCheck() {
    const { sql } = this.storage;
    sql.exec("CREATE TABLE IF NOT EXISTS tx_check (n INTEGER)");
    sql.exec("DELETE FROM tx_check");
    const returned = this.storage.transactionSync(() => {
      sql.exec("INSERT INTO tx_check VALUES (1)");
      return "returned";
    });
    let thrown = null;
    try {
      this.storage.transactionSync(() => {
        sql.exec("INSERT INTO tx_check VALUES (2)");
        throw new Error("abort");
      });
    } catch (error) {
      thrown = error.message;
    }
    let inner = null;
    this.storage.transactionSync(() => {
      sql.exec("INSERT INTO tx_check VALUES (3)");
      try {
        this.storage.transactionSync(() => {
          sql.exec("INSERT INTO tx_check VALUES (4)");
          throw new Error("inner abort");
        });
      } catch (error) {
        inner = error.message;
      }
    });
    let begin = null;
    try {
      sql.exec("BEGIN");
    } catch (error) {
      begin = String(error.message).slice(0, 80);
    }
    const rows = sql.exec("SELECT n FROM tx_check ORDER BY n").toArray().map((row) => row.n);
    sql.exec("DROP TABLE tx_check");
    return {
      ok: returned === "returned" && thrown === "abort" && inner === "inner abort" && rows.join() === "1,3",
      rows,
      returned,
      thrown,
      inner,
      begin,
    };
  }
}

export default {
  async fetch(request, env) {
    const match = new URL(request.url).pathname.match(/^\\/a\\/([^/]+)(\\/.*)$/);
    if (request.method !== "POST" || !match) return new Response("ok");
    return env.CATALOG.getByName(match[1]).fetch(
      new Request("https://catalog.internal" + match[2], { method: "POST", body: request.body }),
    );
  },
};
`;

// --- Corpus and scenario ---------------------------------------------------

const { corpus, failed, importMs } = await loadCorpus(pageId);
const count = SCALE || corpus.length;
let outsideProject = 0;
const pages = Array.from({ length: count }, (_, n) => {
  const source = corpus[n % corpus.length];
  const copy = Math.floor(n / corpus.length);
  const inProject = n % 3 === 0;
  // Project Q: a small second Project of A's, every fiftieth Page outside P.
  const inSmallProject = !inProject && n % 50 === 1;
  const shared = !inProject && !inSmallProject && outsideProject++ % 10 === 0;
  return {
    pageId: pageId(n),
    title: copy ? `${source.title} (${copy})` : source.title,
    sections: source.sections,
    truncated: source.truncated,
    // Content times spread over the 90 days before BASE_MS.
    contentUpdatedAt: new Date(BASE_MS - (n % 90) * DAY).toISOString(),
    inProject,
    inSmallProject,
    ...pushRevisions({ acl: { revision: 1 }, lifecycleRevision: 1 }),
    recipients: [
      { principal: OWNER, source: "owned" },
      ...(shared ? [{ principal: MEMBER, source: "shared" }] : []),
    ],
  };
});
// Each Page host's search push state for its content.
for (const page of pages) page.state = nextPushState(null, await pushSnapshot(page));
const titles = new Map(pages.map((page) => [page.pageId, page.title]));
const projectIds = pages.filter((page) => page.inProject).map((page) => page.pageId);
const smallProjectIds = pages.filter((page) => page.inSmallProject).map((page) => page.pageId);
const bProjects = [
  { owner: OWNER, projectId: "P" },
  { owner: OWNER, projectId: "Q" },
];
const textBytes = (list) =>
  list.reduce(
    (sum, page) =>
      sum +
      utf8(page.title) +
      page.sections.reduce((rows, row) => rows + utf8(row.text) + utf8(row.heading), 0),
    0,
  );

// --- Run -------------------------------------------------------------------

const directory = await mkdtemp(path.join(os.tmpdir(), "pages-user-search-prototype-"));
const celld = await startCelld(directory, {
  name: "pages-user-search-prototype",
  worker: WORKER,
  config: {
    durable_objects: { bindings: [{ name: "CATALOG", class_name: "SearchCatalog" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SearchCatalog"] }],
  },
});
const call = (account, route, body = {}) => celld.post(`/a/${account}${route}`, body);

/** Deliver one push the way a host does: the push, then the follow-up when
 * the recipient answers with missing keys. */
async function deliver(page, recipient, known) {
  const { source } = recipient;
  const first = await call(recipient.principal, "/push", {
    source,
    push: planPush({ ...page, known }),
  });
  if (!first.missing.length) return { first, second: null };
  const second = await call(recipient.principal, "/push", {
    source,
    push: rowsForMissing(page, first.missing),
  });
  return { first, second };
}

/** Push every Page to every recipient; per-delivery times and how many
 * needed a second round trip. */
async function pushAll(known) {
  const times = [];
  let followUps = 0;
  let written = 0;
  for (const page of pages)
    for (const recipient of page.recipients) {
      const { value, ms: elapsed } = await timed(() => deliver(page, recipient, known));
      times.push(elapsed);
      if (value.second) followUps++;
      written += value.first.written + (value.second?.written ?? 0);
    }
  return { times, followUps, written };
}

const sample = async (fn) => {
  const times = [];
  let last;
  for (let round = 0; round < REPEAT; round++) {
    const result = await timed(fn);
    times.push(result.ms);
    last = result.value;
  }
  return { times, last };
};

let failures = 0;
try {
  console.log(`celld: ${celld.version}`);
  const transaction = await call(OWNER, "/transaction-check");
  console.log(
    `transactionSync: ${transaction.ok ? "pass" : "FAIL"} (rows after commit, rollback and nested rollback: [${transaction.rows}]; BEGIN in exec: ${transaction.begin ?? "accepted"})`,
  );
  if (!transaction.ok) failures++;

  console.log(
    `corpus: ${corpus.length} Markdown files imported (${failed.length} failed) in ${ms(importMs)}`,
  );
  const deliveries = pages.reduce((sum, page) => sum + page.recipients.length, 0);
  const sharedPages = pages.filter((page) => page.recipients.length > 1);
  console.log(
    `scenario: ${count} Pages owned by A, ${projectIds.length} in Project P and ${smallProjectIds.length} in Project Q (B is a member of both), ${sharedPages.length} shared directly with B; ${deliveries} deliveries per pass`,
  );

  // A host that knows nothing sends the order alone; the index asks for rows.
  await call(OWNER, "/place", {
    placement: [...projectIds.map((id) => [id, "P"]), ...smallProjectIds.map((id) => [id, "Q"])],
  });
  const cold = await pushAll(null);
  console.log(
    `push, host without memory (order, then missing rows): ${p50p95(cold.times)} per Page per recipient; ${cold.followUps} of ${deliveries} needed the second round trip; ${cold.written} section rows written`,
  );
  // The same content again: the index has every row, so one round trip.
  const warm = await pushAll(null);
  console.log(
    `push, same content again (order only): ${p50p95(warm.times)}; ${warm.followUps} of ${deliveries} needed the second round trip; ${warm.written} section rows written`,
  );

  // One section of one Project Page changes; the host knows what it sent.
  const edited = pages.find((page) => page.inProject && page.sections.length > 2);
  if (edited) {
    const older = { ...edited };
    const known = new Set(planPush({ ...edited, known: null }).order);
    const section = edited.sections[1];
    const text = `${section.text} An added sentence about a pangolin.`;
    edited.sections = edited.sections.map((row) =>
      row === section
        ? { ...row, text, hash: createHash("sha256").update(text).digest("hex") }
        : row,
    );
    edited.contentUpdatedAt = new Date(Date.parse(edited.contentUpdatedAt) + 60_000).toISOString();
    edited.state = nextPushState(older.state, await pushSnapshot(edited));
    const edit = await deliver(edited, edited.recipients[0], known);
    console.log(
      `one section of one Page changed: ${edit.first.written} section row written, ${edit.first.removed} removed, ${edit.first.missing.length} missing (${edited.sections.length} sections)`,
    );
    // The push from before the edit, replayed late and dated later still.
    const replay = await call(OWNER, "/push", {
      source: "owned",
      push: planPush({
        ...older,
        contentUpdatedAt: new Date(Date.parse(edited.contentUpdatedAt) + 60_000).toISOString(),
        known: new Set(),
      }),
    });
    const kept = await call(OWNER, "/search", { query: "pangolin", pageIds: [edited.pageId] });
    console.log(
      `replayed push of the older revision (${older.state.revision} after ${edited.state.revision}): applied ${replay.applied}; the edit is ${kept.length ? "kept" : "LOST"}`,
    );
    if (replay.applied || !kept.length) failures++;
  } else
    console.log("one section of one Page changed: skipped, no Project Page has three sections");

  // B's lift Page: a Project Page that ranks low for LIFT_QUERY without B's
  // activity, the last of A's 20 best P matches besides the edited Page.
  const lowMatches = (
    await call(OWNER, "/search", {
      query: LIFT_QUERY,
      pageIds: projectIds,
      activity: [],
      limit: 20,
    })
  ).filter((hit) => hit.page_id !== edited?.pageId);
  const lowInProject = lowMatches.length > 10 ? lowMatches.at(-1).page_id : null;

  // Activity: A opened two Pages. B opened up to SEARCH_ACTIVITY_MAX Pages it
  // can read, one a day going back from yesterday, and the lift Page now.
  const nowMs = Date.now();
  const touchedByA = pages.slice(-2);
  for (const page of touchedByA)
    await call(OWNER, "/activity", {
      pageId: page.pageId,
      openedAt: new Date(nowMs).toISOString(),
    });
  const readableByB = pages.filter(
    (page) =>
      (page.inProject || page.inSmallProject || page.recipients.length > 1) &&
      page.pageId !== lowInProject,
  );
  const opensByB = readableByB.slice(0, SEARCH_ACTIVITY_MAX - (lowInProject ? 1 : 0));
  for (const [day, page] of opensByB.entries())
    await call(MEMBER, "/activity", {
      pageId: page.pageId,
      openedAt: new Date(nowMs - (day + 1) * DAY).toISOString(),
    });
  if (lowInProject)
    await call(MEMBER, "/activity", {
      pageId: lowInProject,
      openedAt: new Date(nowMs).toISOString(),
    });
  const activityCount = opensByB.length + (lowInProject ? 1 : 0);
  console.log(
    `B opened ${activityCount} Pages; its searches carry ${activityCount} activity entries`,
  );

  const memberSearch = (query, withActivity = true) =>
    call(MEMBER, "/member-search", {
      query,
      limit: 10,
      withActivity,
      projects: bProjects,
    });
  if (lowInProject) {
    // Where B's opened Project Page lands in B's search, with B's activity
    // sent and with none.
    const position = async (query, withActivity) => {
      const at = (await memberSearch(query, withActivity)).findIndex(
        (hit) => hit.page_id === lowInProject,
      );
      return at === -1 ? "not in the top 10" : `#${at + 1} of 10`;
    };
    for (const query of [LIFT_QUERY, ""])
      console.log(
        `B's Project Page opened now (${titles.get(lowInProject)}) for ${query ? query : "the empty query"}: ${await position(query, true)} with B's activity, ${await position(query, false)} without`,
      );
  } else
    console.log(
      `lift check skipped: A's index has ${lowMatches.length} Project matches for ${LIFT_QUERY} besides the edited Page; the check needs more than 10`,
    );

  const searches = {
    A: (query) => call(OWNER, "/search", { query, limit: 10 }),
    B: (query) => memberSearch(query),
  };
  // Rounds alternate between the searches, so warm-up favours none.
  const answers = new Map();
  const timings = new Map(Object.keys(searches).map((label) => [label, []]));
  for (let round = 0; round < REPEAT; round++)
    for (const query of QUERIES)
      for (const [label, run] of Object.entries(searches)) {
        const { value, ms: elapsed } = await timed(() => run(query));
        timings.get(label).push(elapsed);
        answers.set(`${label} ${query}`, value);
      }
  for (const [label, run] of Object.entries(searches)) {
    for (const query of SHOW.filter((query) => !QUERIES.includes(query)))
      answers.set(`${label} ${query}`, await run(query));
    const carried = label === "B" ? `, ${activityCount} activity entries sent to A` : "";
    console.log(
      `search ${label}: ${p50p95(timings.get(label))} over ${QUERIES.length} queries x ${REPEAT} rounds, limit 10${carried}`,
    );
  }

  const reached = new Map();
  for (const [key, hits] of answers)
    if (key.startsWith("B "))
      for (const hit of hits) {
        const label = hit.source === "project" ? `project ${hit.project_id}` : hit.source;
        reached.set(label, (reached.get(label) ?? 0) + 1);
      }
  console.log(
    `B's hits by source over the query set: ${[...reached].map(([label, n]) => `${label} ${n}`).join(", ")}; A's index read once per B search`,
  );

  for (const account of [OWNER, MEMBER]) {
    const stats = await call(account, "/stats");
    const text = textBytes(account === OWNER ? pages : sharedPages);
    console.log(
      `${account} databaseSize: ${kib(stats.databaseSize)} for ${kib(text)} of text (${text ? `${(stats.databaseSize / text).toFixed(1)}x` : "no text"}); ${stats.pages} Pages, ${stats.sections} sections, ${stats.incomplete} incomplete`,
    );
  }

  const allIds = pages.map((page) => page.pageId);
  const backfill = await sample(() =>
    call(OWNER, "/pages-to-index", { pageIds: allIds, builderVersion: SEARCH_BUILDER_VERSION }),
  );
  console.log(
    `pagesToIndex over ${allIds.length} ids: ${p50p95(backfill.times)}; ${backfill.last.length} to index`,
  );

  for (const query of SHOW)
    for (const label of ["A", "B"]) {
      const hits = answers.get(`${label} ${query}`);
      console.log(`top hits for ${query === "" ? "(empty query)" : query}, ${label}:`);
      for (const hit of hits.slice(0, 3)) {
        console.log(
          `  ${titles.get(hit.page_id)}  ${hit.source}${hit.owner ? ` owner ${hit.owner} project ${hit.project_id}` : ""}  ${hit.score === null ? `recent ${new Date(hit.recency_ms).toISOString()}` : `score ${hit.score.toFixed(4)} (text ${hit.text_rank.toFixed(3)})`}${hit.title_match ? "  (title)" : ""}`,
        );
        for (const found of hit.sections.slice(0, 1))
          console.log(`    #${found.anchor ?? "(lead)"}: ${mark(found.snippet)}`);
      }
    }
  console.log(
    `  (A opened: ${touchedByA.map((page) => titles.get(page.pageId)).join(", ")}; B opened ${activityCount} Pages)`,
  );

  // B loses a shared Page at ACL revision 2; the host's last push to B, from
  // ACL revision 1, replayed, must not bring it back.
  const revoked = sharedPages.at(-1);
  if (revoked) {
    const removal = await call(MEMBER, "/remove", {
      pageId: revoked.pageId,
      ...pushRevisions({ acl: { revision: 2 }, lifecycleRevision: 1 }),
    });
    const replay = await call(MEMBER, "/push", {
      source: "shared",
      push: planPush({ ...revoked, known: new Set() }),
    });
    const listed = await call(MEMBER, "/search", { query: "", pageIds: [revoked.pageId] });
    console.log(
      `replayed push after a removal: removal applied ${removal.applied}, replay applied ${replay.applied}; the Page is ${listed.length ? "BACK in" : "still out of"} B's index`,
    );
    if (!removal.applied || replay.applied || listed.length) failures++;
  } else console.log("replay after a removal: skipped, nothing is shared with B");
} catch (error) {
  failures++;
  console.error(`FAIL: ${error.message}`);
} finally {
  await celld.close();
  await rm(directory, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
