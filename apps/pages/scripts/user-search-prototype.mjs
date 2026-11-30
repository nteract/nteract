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
// reads B's object, which asks A's object for P's Pages with
// `personal: false` and merges with B's own activity; no Page object is
// read. P's Pages are asked for two ways: by `projectId`, and by passing
// P's Page ids as `pageIds`, the set an owner's Catalog derives from its
// location entries.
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
const { planPush, rowsForMissing } = await import("../worker/search-push.mjs");
const { SEARCH_BUILDER_VERSION } = await import("../model/search-sections.mjs");
const { SNIPPET_CLOSE, SNIPPET_OPEN } = await import("../worker/search-index.mjs");

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : Number(args[index + 1]);
};
const SCALE = option("--scale", 0);
const REPEAT = option("--repeat", 20);
const OWNER = "A";
const MEMBER = "B";
const PROJECT = "P";
const pageId = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-${"0".repeat(12)}`;
const DAY = 24 * 60 * 60 * 1000;
const BASE_MS = Date.parse("2026-11-01T00:00:00.000Z");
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
        return index.applyPagePush(storage, body.push, { source: body.source, projectId: body.projectId });
      case "/remove":
        index.removePage(storage, body.pageId);
        return { ok: true };
      case "/activity":
        index.recordPageActivity(storage, body);
        return { ok: true };
      case "/search":
        return index.searchIndex(storage, body);
      case "/member-search":
        return this.memberSearch(body);
      case "/pages-to-index":
        return index.pagesToIndex(storage, body.pageIds, body.builderVersion);
      case "/stats":
        return { databaseSize: storage.sql.databaseSize, ...index.indexStats(storage) };
      case "/transaction-check":
        return this.transactionCheck();
    }
    throw new Error("not found: " + pathname);
  }

  /** This account's own index, then each Project owner's index searched for
   * that Project's Pages without the owner's activity, merged with this
   * account's activity. One object per distinct owner, and no Page object. */
  async memberSearch({ query, projects, limit, sort }) {
    const now = Date.now();
    const own = index.searchIndex(this.storage, { query, limit, sort, now });
    const foreign = await Promise.all(
      projects.map(async ({ owner, projectId, pageIds }) => {
        const response = await this.env.CATALOG.getByName(owner).fetch(
          new Request("https://catalog.internal/search", {
            method: "POST",
            body: JSON.stringify({ query, projectId, pageIds, limit, sort, personal: false, now }),
          }),
        );
        const value = await response.json();
        if (!response.ok) throw new Error(owner + ": " + value.error);
        return value;
      }),
    );
    const lists = [own, ...foreign];
    const activity = index.readPageActivity(this.storage, lists.flat().map((hit) => hit.page_id));
    return index.mergeHits(lists, { activity, now, limit, sort });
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
  const shared = !inProject && outsideProject++ % 10 === 0;
  return {
    pageId: pageId(n),
    title: copy ? `${source.title} (${copy})` : source.title,
    sections: source.sections,
    truncated: source.truncated,
    // Content times spread over the 90 days before BASE_MS.
    contentUpdatedAt: new Date(BASE_MS - (n % 90) * DAY).toISOString(),
    projectId: inProject ? PROJECT : null,
    recipients: [
      { principal: OWNER, source: "owned" },
      ...(shared ? [{ principal: MEMBER, source: "shared" }] : []),
    ],
  };
});
const titles = new Map(pages.map((page) => [page.pageId, page.title]));
const projectIds = pages.filter((page) => page.projectId).map((page) => page.pageId);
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
  const body = {
    source: recipient.source,
    projectId: recipient.source === "owned" ? page.projectId : undefined,
  };
  const first = await call(recipient.principal, "/push", {
    ...body,
    push: planPush({ ...page, known }),
  });
  if (!first.missing.length) return { first, second: null };
  const second = await call(recipient.principal, "/push", {
    ...body,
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
    `scenario: ${count} Pages owned by A, ${projectIds.length} in Project P, ${sharedPages.length} shared directly with B; ${deliveries} deliveries per pass`,
  );

  // A host that knows nothing sends the order alone; the index asks for rows.
  const cold = await pushAll(null);
  console.log(
    `push, host without memory (order, then missing rows): ${p50p95(cold.times)} per Page per recipient; ${cold.followUps} of ${deliveries} needed the second round trip; ${cold.written} rows written`,
  );
  // The same content again: the index has every row, so one round trip.
  const warm = await pushAll(null);
  console.log(
    `push, same content again (order only): ${p50p95(warm.times)}; ${warm.followUps} of ${deliveries} needed the second round trip; ${warm.written} rows written`,
  );

  // One section of one Project Page changes; the host knows what it sent.
  const edited = pages.find((page) => page.projectId && page.sections.length > 2);
  const known = new Set(planPush({ ...edited, known: null }).order);
  const section = edited.sections[1];
  const text = `${section.text} An added sentence about a pangolin.`;
  edited.sections = edited.sections.map((row) =>
    row === section ? { ...row, text, hash: createHash("sha256").update(text).digest("hex") } : row,
  );
  edited.contentUpdatedAt = new Date(Date.parse(edited.contentUpdatedAt) + 60_000).toISOString();
  const edit = await deliver(edited, edited.recipients[0], known);
  console.log(
    `one section of one Page changed: ${edit.first.written} row written, ${edit.first.removed} removed, ${edit.first.missing.length} missing (${edited.sections.length} sections)`,
  );

  // Activity: A opened two Pages; B opened one Project Page and one shared Page.
  const now = new Date().toISOString();
  const touchedByA = [pages[count - 1], pages[count - 2]];
  const touchedByB = [pages.find((page) => page.projectId && page !== edited), sharedPages.at(-1)];
  for (const page of touchedByA)
    await call(OWNER, "/activity", { pageId: page.pageId, openedAt: now });
  for (const page of touchedByB)
    await call(MEMBER, "/activity", { pageId: page.pageId, openedAt: now });

  const searches = {
    A: (query) => call(OWNER, "/search", { query, limit: 10 }),
    "B by projectId": (query) =>
      call(MEMBER, "/member-search", {
        query,
        limit: 10,
        projects: [{ owner: OWNER, projectId: PROJECT }],
      }),
    "B by pageIds": (query) =>
      call(MEMBER, "/member-search", {
        query,
        limit: 10,
        projects: [{ owner: OWNER, pageIds: projectIds }],
      }),
  };
  const answers = new Map();
  for (const [label, run] of Object.entries(searches)) {
    const all = [];
    for (const query of QUERIES) {
      const { times, last } = await sample(() => run(query));
      all.push(...times);
      answers.set(`${label} ${query}`, last);
    }
    for (const query of SHOW.filter((query) => !QUERIES.includes(query)))
      answers.set(`${label} ${query}`, await run(query));
    console.log(
      `search ${label}: ${p50p95(all)} over ${QUERIES.length} queries x ${REPEAT} rounds, limit 10`,
    );
  }

  for (const account of [OWNER, MEMBER]) {
    const stats = await call(account, "/stats");
    const text = textBytes(account === OWNER ? pages : sharedPages);
    console.log(
      `${account} databaseSize: ${kib(stats.databaseSize)} for ${kib(text)} of text (${(stats.databaseSize / text).toFixed(1)}x); ${stats.pages} Pages, ${stats.sections} sections, ${stats.incomplete} incomplete`,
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
    for (const label of ["A", "B by projectId"]) {
      const hits = answers.get(`${label} ${query}`);
      console.log(`top hits for ${query === "" ? "(empty query)" : query}, ${label}:`);
      for (const hit of hits.slice(0, 3)) {
        console.log(
          `  ${titles.get(hit.page_id)}  ${hit.source}${hit.project_id ? ` ${hit.project_id}` : ""}  ${hit.rank === null ? `content ${hit.content_updated_at}` : `rank ${hit.rank.toFixed(3)} (text ${hit.text_rank.toFixed(3)})`}${hit.title_match ? "  (title)" : ""}`,
        );
        for (const found of hit.sections.slice(0, 1))
          console.log(`    #${found.anchor ?? "(lead)"}: ${mark(found.snippet)}`);
      }
    }
  const touched = (list) => list.map((page) => titles.get(page.pageId)).join(", ");
  console.log(`  (A opened: ${touched(touchedByA)}; B opened: ${touched(touchedByB)})`);
} catch (error) {
  failures++;
  console.error(`FAIL: ${error.message}`);
} finally {
  await celld.close();
  await rm(directory, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;
