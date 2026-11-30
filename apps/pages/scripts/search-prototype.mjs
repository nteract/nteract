// Body-text search over real Markdown: indexes the repository's own docs as
// Pages and times writes and queries. Records timings; gates on nothing.
//
//   node scripts/search-prototype.mjs [--celld] [--scale N] [--repeat R]
//
// The corpus (scripts/search-corpus.mjs) is the repository's Markdown docs,
// each imported as a Page document and projected into search sections; this
// script writes them with worker/search-index.mjs. The catalog tables come
// from the real catalog migrations, with access rows spread over several
// principals: each Page has an owner, every fourth is shared with the next
// principal, and every twenty-fifth with everyone. A ninth principal, the broad reader, holds a
// row for every Page. Queries run as the first principal (narrow: about a
// sixth of the Pages) and as the broad reader.
//
// The default backend is the SQLite D1 test double on a temp file. --celld
// bundles a small Worker around worker/search-index.mjs, runs it under
// `celld dev` with a D1 binding, and drives it over HTTP. --scale N indexes N
// Pages, cycling through the corpus with distinct ids. Nothing is fetched
// from a network.
//
// It prints corpus and index sizes, write time per Page, query p50/p95, the
// top hits for three queries, and the same corpus under a trigram tokenizer.
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The catalog migrations import modules that need the tsconfig paths, so the
// script runs itself under tsx.
if (!process.env.PAGES_SEARCH_PROTOTYPE_CHILD) {
  const result = spawnSync(
    path.join(app, "node_modules/.bin/tsx"),
    [
      "--tsconfig",
      path.join(app, "tsconfig.json"),
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
    ],
    { cwd: app, stdio: "inherit", env: { ...process.env, PAGES_SEARCH_PROTOTYPE_CHILD: "1" } },
  );
  process.exit(result.status ?? 1);
}

const { loadCorpus } = await import("./search-corpus.mjs");
const { startCelld } = await import("./celld-dev.mjs");
const { CATALOG_MIGRATIONS, migrateCatalogIndex } = await import("../worker/catalog-index.mjs");
const search = await import("../worker/search-index.mjs");
const { SNIPPET_CLOSE, SNIPPET_OPEN } = await import("../worker/search-text.mjs");
const { SqliteD1 } = await import("../test/sqlite-d1.mjs");

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : Number(args[index + 1]);
};
const CELLD = args.includes("--celld");
const SCALE = option("--scale", 0);
const REPEAT = option("--repeat", 20);
const PRINCIPALS = 8;
const principal = (n) => `user:bench:p${n}`;
const BROAD = "user:bench:everything";
const READERS = [
  ["narrow", principal(0)],
  ["broad", BROAD],
];
const pageId = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-${"0".repeat(12)}`;
const CONTENT_TIME = "2026-11-01T00:00:00.000Z";

const QUERIES = [
  ["word", "automerge"],
  ["word", "kernel"],
  ["phrase", '"page host"'],
  ["phrase", '"durable object"'],
  ["prefix", "migrat"],
  ["identifier", "content_updated_at"],
  ["words", "page host access"],
  ["word", "celld"],
  ["two-char", "D1"],
  ["no hits", "xyzzyplugh"],
];
const SHOW = ["content_updated_at", '"page host"', "migrat"];

const utf8 = (text) => Buffer.byteLength(text ?? "", "utf8");
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const ms = (value) => `${value.toFixed(2)} ms`;
const kib = (bytes) => `${(bytes / 1024).toFixed(0)} KiB`;
const mark = (snippet) =>
  snippet.replaceAll(SNIPPET_OPEN, "«").replaceAll(SNIPPET_CLOSE, "»").replace(/\s+/g, " ");

// --- Corpus ---------------------------------------------------------------

const { corpus, failed, importMs } = await loadCorpus(pageId);
const count = SCALE || corpus.length;
const pages = Array.from({ length: count }, (_, n) => {
  const source = corpus[n % corpus.length];
  const copy = Math.floor(n / corpus.length);
  return {
    pageId: pageId(n),
    title: copy ? `${source.title} (${copy})` : source.title,
    sections: source.sections,
    truncated: source.truncated,
    owner: principal(n % PRINCIPALS),
    shared: [
      ...(n % 4 === 0 ? [principal((n + 1) % PRINCIPALS)] : []),
      ...(n % 25 === 0 ? Array.from({ length: PRINCIPALS }, (_, p) => principal(p)) : []),
      BROAD,
    ],
  };
});
const catalogPages = pages.map((page) => ({
  page_id: page.pageId,
  owner: page.owner,
  title: page.title,
  title_search: page.title.toLowerCase(),
  created_at: CONTENT_TIME,
  updated_at: CONTENT_TIME,
}));
const catalogAccess = pages.flatMap((page) => {
  const rows = new Map([[page.owner, "owner"]]);
  for (const reader of page.shared) if (!rows.has(reader)) rows.set(reader, "member");
  return [...rows].map(([who, source]) => ({
    page_id: page.pageId,
    principal: who,
    role: source === "owner" ? "owner" : "viewer",
    source,
    updated_at: CONTENT_TIME,
    title: page.title,
    title_search: page.title.toLowerCase(),
  }));
});
const SEED_PAGES = `INSERT INTO pages_catalog_pages
  (page_id, owner, title, title_search, created_at, updated_at)
  SELECT value ->> 'page_id', value ->> 'owner', value ->> 'title', value ->> 'title_search',
    value ->> 'created_at', value ->> 'updated_at' FROM json_each(?)`;
const SEED_ACCESS = `INSERT INTO pages_catalog_access
  (page_id, principal, role, source, updated_at, title, title_search)
  SELECT value ->> 'page_id', value ->> 'principal', value ->> 'role', value ->> 'source',
    value ->> 'updated_at', value ->> 'title', value ->> 'title_search' FROM json_each(?)`;
const titles = new Map(pages.map((page) => [page.pageId, page.title]));

// --- Backends -------------------------------------------------------------

/** The local backend: the D1 test double on a temp file. */
async function localBackend(directory) {
  const file = path.join(directory, "search.sqlite");
  const db = new SqliteD1(file);
  return {
    name: "SqliteD1 (node:sqlite)",
    version: db.sqlite.prepare("SELECT sqlite_version() AS v").get().v,
    async setup() {
      await migrateCatalogIndex(db);
      await search.migrateSearchIndex(db);
    },
    async seed(sql, chunk) {
      await db.prepare(sql).bind(chunk).run();
    },
    write: (page) => search.writePageSearch(db, page),
    search: (who, query) => search.searchPages(db, { principal: who, query, limit: 10 }),
    sql: async (sql, ...params) =>
      (
        await db
          .prepare(sql)
          .bind(...params)
          .all()
      ).results,
    size: async () => (await stat(file)).size,
    close: async () => db.sqlite.close(),
  };
}

const WORKER = `
import { migrateSchema } from ${JSON.stringify(path.join(app, "worker/d1-schema.mjs"))};
import * as search from ${JSON.stringify(path.join(app, "worker/search-index.mjs"))};
const json = (value, status = 200) => Response.json(value, { status });
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method !== "POST") return new Response("ok");
    const body = await request.json();
    try {
      switch (pathname) {
        case "/setup":
          await migrateSchema(env.DB, { table: "pages_catalog_schema", migrations: body.migrations });
          return json({ version: await search.migrateSearchIndex(env.DB) });
        case "/seed":
          await env.DB.prepare(body.sql).bind(body.chunk).run();
          return json({ ok: true });
        case "/write":
          return json(await search.writePageSearch(env.DB, body));
        case "/search":
          return json(await search.searchPages(env.DB, body));
        case "/sql":
          return json((await env.DB.prepare(body.sql).bind(...(body.params ?? [])).all()).results);
      }
      return json({ error: "not found" }, 404);
    } catch (error) {
      return json({ error: String(error?.message ?? error), code: error?.code }, 500);
    }
  },
};
`;

async function filesUnder(directory) {
  const out = [];
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(file)));
    else out.push(file);
  }
  return out;
}

/** The celld backend: the Worker above under `celld dev`, over HTTP. */
async function celldBackend(directory) {
  const { version, post, close } = await startCelld(directory, {
    name: "pages-search-prototype",
    worker: WORKER,
    config: { d1_databases: [{ binding: "DB", database_name: "search", database_id: "search" }] },
  });
  // celld keeps each D1 database as `db.sqlite` with its WAL, a Litestream
  // log of LTX files (one per write transaction), and its own object store
  // (`objects.sqlite3`). The last size reading, by kind.
  let files = {};
  const sqlFiles = async () => {
    files = { db: 0, wal: 0, ltx: 0, other: 0 };
    for (const file of await filesUnder(directory)) {
      const name = path.basename(file);
      if (name === "index.js" || name === "wrangler.json") continue;
      const kind =
        name === "db.sqlite"
          ? "db"
          : /-(wal|shm)$/.test(name)
            ? "wal"
            : name.endsWith(".ltx")
              ? "ltx"
              : "other";
      files[kind] += (await stat(file)).size;
    }
    return files.db;
  };
  return {
    name: "celld D1 over HTTP",
    version,
    setup: () => post("/setup", { migrations: CATALOG_MIGRATIONS }),
    seed: (sql, chunk) => post("/seed", { sql, chunk }),
    write: (page) => post("/write", page),
    search: (who, query) => post("/search", { principal: who, query, limit: 10 }),
    sql: (sql, ...params) => post("/sql", { sql, params }),
    // The database's own size from its page count, when D1 allows the pragma;
    // otherwise celld's `db.sqlite` file.
    sizeNote: () =>
      files.db === undefined
        ? ""
        : `; beside it on disk: WAL ${kib(files.wal)}, LTX log ${kib(files.ltx)}, other celld files ${kib(files.other)}`,
    async size() {
      try {
        const [row] = await post("/sql", {
          sql: "SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()",
        });
        return row.bytes;
      } catch {
        return sqlFiles();
      }
    },
    close,
  };
}

// --- Run ------------------------------------------------------------------

const directory = await mkdtemp(path.join(os.tmpdir(), "pages-search-prototype-"));
const backend = CELLD ? await celldBackend(directory) : await localBackend(directory);
try {
  await backend.setup();
  for (const chunk of search.jsonChunks(catalogPages)) await backend.seed(SEED_PAGES, chunk);
  for (const chunk of search.jsonChunks(catalogAccess)) await backend.seed(SEED_ACCESS, chunk);
  const sizeBefore = await backend.size();

  const writeTimes = [];
  let written = 0;
  let sectionCount = 0;
  let textBytes = 0;
  const writeFailures = [];
  for (const page of pages) {
    const started = performance.now();
    try {
      const result = await backend.write({
        pageId: page.pageId,
        title: page.title,
        sections: page.sections,
        contentUpdatedAt: CONTENT_TIME,
        truncated: page.truncated,
      });
      written += result.written;
    } catch (error) {
      writeFailures.push(`${page.title}: ${error.message}`);
    }
    writeTimes.push(performance.now() - started);
    sectionCount += page.sections.length;
    textBytes += page.sections.reduce((sum, row) => sum + utf8(row.text) + utf8(row.heading), 0);
  }
  await backend.sql(
    "INSERT INTO pages_catalog_search_fts (pages_catalog_search_fts) VALUES ('optimize')",
  );
  const sizeAfter = await backend.size();

  const timings = new Map();
  const answers = new Map();
  for (let round = 0; round < REPEAT; round++)
    for (const [, who] of READERS)
      for (const [, query] of QUERIES) {
        const key = `${who} ${query}`;
        const started = performance.now();
        const result = await backend.search(who, query);
        if (!timings.has(key)) timings.set(key, []);
        timings.get(key).push(performance.now() - started);
        answers.set(key, result);
      }

  // The same sections under a trigram tokenizer, in a scratch table.
  await backend.sql(`CREATE VIRTUAL TABLE scratch_trigram USING fts5(heading, body,
    content = 'pages_catalog_search_sections', content_rowid = 'id', tokenize = 'trigram')`);
  const beforeTrigram = await backend.size();
  await backend.sql("INSERT INTO scratch_trigram (scratch_trigram) VALUES ('rebuild')");
  await backend.sql("INSERT INTO scratch_trigram (scratch_trigram) VALUES ('optimize')");
  const trigramBytes = (await backend.size()) - beforeTrigram;
  const compare = async (table, expression) => {
    const started = performance.now();
    try {
      const [row] = await backend.sql(
        `SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`,
        expression,
      );
      return { rows: row.n, ms: performance.now() - started };
    } catch (error) {
      return { error: error.message, ms: performance.now() - started };
    }
  };
  const trigramCases = [
    ["content_updated_at", '"content_updated_at"', '"content_updated_at"'],
    ["ted_at (substring)", '"ted_at"', '"ted_at"'],
    ["D1 (2 chars)", '"D1"', '"D1"'],
    ["migrat (prefix)", '"migrat"*', '"migrat"'],
  ];
  const trigram = [];
  for (const [label, porter, tri] of trigramCases)
    trigram.push({
      label,
      porter: await compare("pages_catalog_search_fts", porter),
      trigram: await compare("scratch_trigram", tri),
    });

  // --- Report ---------------------------------------------------------------
  console.log(`backend: ${backend.name} (${backend.version})`);
  console.log(
    `corpus: ${corpus.length} Markdown files imported (${failed.length} failed) in ${ms(importMs)}`,
  );
  for (const line of failed) console.log(`  import failed: ${line}`);
  console.log(
    `index: ${count} Pages, ${sectionCount} sections, ${kib(textBytes)} text, ${catalogAccess.length} access rows over ${PRINCIPALS + 1} principals`,
  );
  console.log(
    `  truncated Pages: ${pages.filter((page) => page.truncated).length}; rows written: ${written}; write failures: ${writeFailures.length}`,
  );
  for (const line of writeFailures.slice(0, 5)) console.log(`  write failed: ${line}`);
  console.log(
    `database: ${kib(sizeBefore)} catalog only, ${kib(sizeAfter)} with search (+${kib(sizeAfter - sizeBefore)})${backend.sizeNote?.() ?? ""}`,
  );
  console.log(
    `write per Page: mean ${ms(writeTimes.reduce((a, b) => a + b, 0) / writeTimes.length)}, p50 ${ms(percentile(writeTimes, 50))}, p95 ${ms(percentile(writeTimes, 95))}`,
  );
  const readable = (who) => catalogAccess.filter((row) => row.principal === who).length;
  for (const [label, who] of READERS) {
    console.log(
      `queries as ${label} reader (${readable(who)} Pages), ${REPEAT} rounds each, limit 10:`,
    );
    const all = [];
    for (const [kind, query] of QUERIES) {
      const samples = timings.get(`${who} ${query}`);
      all.push(...samples);
      console.log(
        `  ${kind.padEnd(10)} ${query.padEnd(20)} pages ${String(answers.get(`${who} ${query}`).length).padStart(2)}  p50 ${ms(percentile(samples, 50))}  p95 ${ms(percentile(samples, 95))}`,
      );
    }
    console.log(`  all queries: p50 ${ms(percentile(all, 50))}, p95 ${ms(percentile(all, 95))}`);
  }
  for (const query of SHOW) {
    console.log(`top hits for ${query} (broad reader):`);
    for (const page of answers.get(`${BROAD} ${query}`).slice(0, 3)) {
      console.log(
        `  ${titles.get(page.page_id)}  rank ${page.rank.toFixed(3)}${page.title_match ? "  (title)" : ""}`,
      );
      for (const section of page.sections.slice(0, 2))
        console.log(
          `    #${section.anchor ?? "(lead)"} ${section.node_id ?? ""}: ${mark(section.snippet)}`,
        );
    }
  }
  console.log(
    `trigram scratch index: +${kib(trigramBytes)} (porter unicode61 index and rows: +${kib(sizeAfter - sizeBefore)})`,
  );
  for (const { label, porter, trigram: tri } of trigram)
    console.log(
      `  ${label.padEnd(22)} porter ${porter.error ? `error: ${porter.error}` : `${porter.rows} rows`} (${ms(porter.ms)})  trigram ${tri.error ? `error: ${tri.error}` : `${tri.rows} rows`} (${ms(tri.ms)})`,
    );
} finally {
  await backend.close();
  await rm(directory, { recursive: true, force: true });
}
