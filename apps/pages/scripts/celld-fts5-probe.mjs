// Probe which SQLite FTS5 features a celld D1 binding and a SQLite Durable
// Object support, before Pages builds body-text search on them.
//
//   CELLD_BIN=/path/to/celld node scripts/celld-fts5-probe.mjs
//
// It starts celld on an inline worker with a D1 binding and a SQLite Durable
// Object class, asks the worker to run each case, and prints one pass or fail
// line per case with the error text. Exit status 0 means every case passed,
// 2 means at least one failed.
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const celld = process.env.CELLD_BIN || "celld";

// Each case runs on its own tables, so one failure does not cascade. A case
// throws to fail and returns a short detail string to pass.
const worker = `
const cases = [];
const probe = (name, run) => cases.push([name, run]);
const expect = (ok, message) => { if (!ok) throw new Error(message); };
const rows = async (db, sql, ...values) => (await db.prepare(sql).bind(...values).all()).results;
const run = (db, sql, ...values) => db.prepare(sql).bind(...values).run();

const SECTIONS = [
  { heading: "Install celld", body: "Download the binary and run the installer on Linux." },
  { heading: "Search design", body: "Searching page bodies uses an index of sections." },
  { heading: "Catalog projection", body: "The column content_updated_at fences late writes." },
];

async function porterTable(db, name) {
  await run(db, \`CREATE VIRTUAL TABLE \${name} USING fts5(heading, body, tokenize='porter unicode61 remove_diacritics 2', prefix='2 3')\`);
  await run(db, \`INSERT INTO \${name}(rowid, heading, body) SELECT key + 1, value ->> 'heading', value ->> 'body' FROM json_each(?)\`, JSON.stringify(SECTIONS));
}

probe("sqlite_version()", async (db) => {
  const [row] = await rows(db, "SELECT sqlite_version() AS v");
  return row.v;
});

probe("fts5 porter unicode61 remove_diacritics 2, prefix='2 3'", async (db) => {
  await run(db, "CREATE VIRTUAL TABLE p_porter USING fts5(heading, body, tokenize='porter unicode61 remove_diacritics 2', prefix='2 3')");
  await run(db, "INSERT INTO p_porter(heading, body) VALUES ('Café', 'Résumé writing')");
  const found = await rows(db, "SELECT rowid FROM p_porter WHERE p_porter MATCH 'resume'");
  expect(found.length === 1, "diacritic folding did not match");
  return "created; 'resume' matches 'Résumé'";
});

probe("fts5 trigram", async (db) => {
  await run(db, "CREATE VIRTUAL TABLE p_trigram USING fts5(body, tokenize='trigram')");
  await run(db, "INSERT INTO p_trigram(body) VALUES ('the content_updated_at column')");
  const found = await rows(db, "SELECT rowid FROM p_trigram WHERE p_trigram MATCH '\\"ted_at\\"'");
  expect(found.length === 1, "substring did not match");
  return "created; substring 'ted_at' matches";
});

probe("external content table synced by triggers", async (db) => {
  await run(db, "CREATE TABLE p_docs(id INTEGER PRIMARY KEY, heading TEXT, body TEXT)");
  await run(db, "CREATE VIRTUAL TABLE p_ext USING fts5(heading, body, content='p_docs', content_rowid='id', tokenize='porter unicode61')");
  await run(db, "CREATE TRIGGER p_docs_ai AFTER INSERT ON p_docs BEGIN INSERT INTO p_ext(rowid, heading, body) VALUES (new.id, new.heading, new.body); END");
  await run(db, "CREATE TRIGGER p_docs_ad AFTER DELETE ON p_docs BEGIN INSERT INTO p_ext(p_ext, rowid, heading, body) VALUES ('delete', old.id, old.heading, old.body); END");
  await run(db, "CREATE TRIGGER p_docs_au AFTER UPDATE ON p_docs BEGIN INSERT INTO p_ext(p_ext, rowid, heading, body) VALUES ('delete', old.id, old.heading, old.body); INSERT INTO p_ext(rowid, heading, body) VALUES (new.id, new.heading, new.body); END");
  await run(db, "INSERT INTO p_docs(id, heading, body) VALUES (1, 'Alpha', 'apples and pears')");
  await run(db, "UPDATE p_docs SET body = 'bananas only' WHERE id = 1");
  const apples = await rows(db, "SELECT rowid FROM p_ext WHERE p_ext MATCH 'apples'");
  const bananas = await rows(db, "SELECT rowid FROM p_ext WHERE p_ext MATCH 'bananas'");
  expect(apples.length === 0 && bananas.length === 1, "update trigger did not resync");
  await run(db, "DELETE FROM p_docs WHERE id = 1");
  const gone = await rows(db, "SELECT rowid FROM p_ext WHERE p_ext MATCH 'bananas'");
  expect(gone.length === 0, "delete trigger did not resync");
  return "insert, update and delete triggers keep the index in sync";
});

probe("multi-row insert from one bound JSON parameter via json_each", async (db) => {
  await porterTable(db, "p_json");
  const [row] = await rows(db, "SELECT count(*) AS n FROM p_json");
  expect(row.n === SECTIONS.length, "expected " + SECTIONS.length + " rows, got " + row.n);
  return row.n + " rows";
});

probe("MATCH with bm25 weights, snippet(), highlight()", async (db) => {
  await porterTable(db, "p_rank");
  const found = await rows(db,
    "SELECT rowid, bm25(p_rank, 10.0, 1.0) AS rank, snippet(p_rank, 1, char(2), char(3), '…', 8) AS snip, highlight(p_rank, 0, '[', ']') AS hl FROM p_rank WHERE p_rank MATCH 'search' ORDER BY rank");
  expect(found.length === 1, "expected one hit, got " + found.length);
  expect(found[0].snip.includes("\\u0002"), "snippet marker missing");
  expect(found[0].hl === "[Search] design", "highlight was " + found[0].hl);
  return "rank " + found[0].rank.toFixed(3) + ", highlight " + JSON.stringify(found[0].hl);
});

probe("phrase, prefix and column filter queries", async (db) => {
  await porterTable(db, "p_query");
  const phrase = await rows(db, "SELECT rowid FROM p_query WHERE p_query MATCH ?", '"run the installer"');
  const prefix = await rows(db, "SELECT rowid FROM p_query WHERE p_query MATCH ?", '"proj"*');
  const column = await rows(db, "SELECT rowid FROM p_query WHERE p_query MATCH ?", 'heading : "install"');
  const columnMiss = await rows(db, "SELECT rowid FROM p_query WHERE p_query MATCH ?", 'heading : "binary"');
  expect(phrase.length === 1, "phrase");
  expect(prefix.length === 1, "prefix");
  expect(column.length === 1 && columnMiss.length === 0, "column filter");
  return "phrase 1, prefix 1, column filter 1 (0 outside the column)";
});

probe("delete by rowid, then the text no longer matches", async (db) => {
  await porterTable(db, "p_delete");
  await run(db, "DELETE FROM p_delete WHERE rowid = 1");
  const found = await rows(db, "SELECT rowid FROM p_delete WHERE p_delete MATCH 'installer'");
  expect(found.length === 0, "deleted text still matches");
  return "deleted row no longer matches";
});

probe("db.batch atomicity: failing last statement leaves FTS unchanged", async (db) => {
  await porterTable(db, "p_batch");
  let failed = false;
  try {
    await db.batch([
      db.prepare("INSERT INTO p_batch(heading, body) VALUES ('Zebra', 'zebras everywhere')"),
      db.prepare("DELETE FROM p_batch WHERE rowid = 1"),
      db.prepare("INSERT INTO p_batch_missing(x) VALUES (1)"),
    ]);
  } catch {
    failed = true;
  }
  expect(failed, "the batch did not fail");
  const zebra = await rows(db, "SELECT rowid FROM p_batch WHERE p_batch MATCH 'zebra'");
  const install = await rows(db, "SELECT rowid FROM p_batch WHERE p_batch MATCH 'installer'");
  expect(zebra.length === 0 && install.length === 1, "partial batch visible");
  return "batch rolled back";
});

probe("'optimize', 'rebuild' and 'integrity-check' commands", async (db) => {
  await run(db, "CREATE TABLE p_cmd_docs(id INTEGER PRIMARY KEY, heading TEXT, body TEXT)");
  await run(db, "CREATE VIRTUAL TABLE p_cmd USING fts5(heading, body, content='p_cmd_docs', content_rowid='id')");
  await run(db, "INSERT INTO p_cmd_docs(heading, body) SELECT value ->> 'heading', value ->> 'body' FROM json_each(?)", JSON.stringify(SECTIONS));
  await run(db, "INSERT INTO p_cmd(p_cmd) VALUES ('rebuild')");
  await run(db, "INSERT INTO p_cmd(p_cmd) VALUES ('optimize')");
  await run(db, "INSERT INTO p_cmd(p_cmd, rank) VALUES ('integrity-check', 1)");
  const found = await rows(db, "SELECT rowid FROM p_cmd WHERE p_cmd MATCH 'installer'");
  expect(found.length === 1, "rebuild did not index content");
  return "all three ran; rebuild indexed the content table";
});

probe("fts5vocab table", async (db) => {
  await porterTable(db, "p_vocab");
  await run(db, "CREATE VIRTUAL TABLE p_vocab_terms USING fts5vocab(p_vocab, 'row')");
  const found = await rows(db, "SELECT term, doc, cnt FROM p_vocab_terms ORDER BY cnt DESC, term LIMIT 3");
  expect(found.length > 0, "no vocabulary rows");
  return found.map((row) => row.term + "×" + row.cnt).join(", ");
});

async function runD1(env) {
  const results = [];
  for (const [name, fn] of cases) {
    try {
      results.push({ name: "D1: " + name, ok: true, detail: String(await fn(env.DB)) });
    } catch (error) {
      results.push({ name: "D1: " + name, ok: false, detail: String(error?.message ?? error) });
    }
  }
  return results;
}

export class Probe {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
  }
  fetch() {
    const results = [];
    const step = (name, fn) => {
      try {
        results.push({ name: "Durable Object: " + name, ok: true, detail: String(fn()) });
      } catch (error) {
        results.push({ name: "Durable Object: " + name, ok: false, detail: String(error?.message ?? error) });
      }
    };
    step("sqlite_version()", () => this.sql.exec("SELECT sqlite_version() AS v").one().v);
    step("create fts5 porter unicode61 + trigram", () => {
      this.sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS o_fts USING fts5(heading, body, tokenize='porter unicode61 remove_diacritics 2', prefix='2 3')");
      this.sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS o_tri USING fts5(body, tokenize='trigram')");
      return "created";
    });
    step("insert via json_each", () => {
      this.sql.exec("DELETE FROM o_fts");
      this.sql.exec("INSERT INTO o_fts(heading, body) SELECT value ->> 'heading', value ->> 'body' FROM json_each(?)", JSON.stringify(${JSON.stringify(
        [
          { heading: "Install celld", body: "Download the binary and run the installer." },
          { heading: "Search design", body: "Searching page bodies uses sections." },
        ],
      )}));
      return this.sql.exec("SELECT count(*) AS n FROM o_fts").one().n + " rows";
    });
    step("MATCH with bm25 and snippet", () => {
      const found = this.sql.exec("SELECT rowid, bm25(o_fts, 10.0, 1.0) AS rank, snippet(o_fts, 1, '[', ']', '…', 8) AS snip FROM o_fts WHERE o_fts MATCH ? ORDER BY rank", '"search"').toArray();
      if (found.length !== 1) throw new Error("expected one hit, got " + found.length);
      return found[0].snip;
    });
    return Response.json(results);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/d1") return Response.json(await runD1(env));
    if (url.pathname === "/object") return env.PROBE.getByName("fts5").fetch(request);
    return new Response("ok");
  },
};
`;

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const dir = await mkdtemp(path.join(os.tmpdir(), "celld-fts5-probe-"));
await writeFile(path.join(dir, "index.js"), worker);
await writeFile(
  path.join(dir, "wrangler.json"),
  JSON.stringify({
    name: "celld-fts5-probe",
    main: "index.js",
    no_bundle: true,
    compatibility_date: "2026-10-01",
    d1_databases: [{ binding: "DB", database_name: "probe", database_id: "probe" }],
    durable_objects: { bindings: [{ name: "PROBE", class_name: "Probe" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Probe"] }],
  }),
);
const version = execFileSync(celld, ["--version"], { encoding: "utf8" }).trim();
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const env = Object.fromEntries(
  ["PATH", "HOME", "TMPDIR"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
);
const child = spawn(
  celld,
  ["dev", dir, "--host", "127.0.0.1", "--port", String(port), "--no-watch"],
  { env, stdio: "ignore", detached: true },
);
let failed = 0;
try {
  for (let i = 0; ; i++) {
    if (i > 300) throw new Error("celld did not start");
    try {
      if ((await fetch(`${base}/`, { signal: AbortSignal.timeout(500) })).ok) break;
    } catch {}
    await sleep(100);
  }
  console.log(version);
  for (const route of ["/d1", "/object"]) {
    const response = await fetch(`${base}${route}`, { signal: AbortSignal.timeout(30_000) });
    const body = await response.text();
    let results;
    try {
      results = JSON.parse(body);
    } catch {
      results = [
        { name: route, ok: false, detail: `HTTP ${response.status}: ${body.slice(0, 500)}` },
      ];
    }
    for (const { name, ok, detail } of results) {
      if (!ok) failed++;
      console.log(`${ok ? "pass" : "FAIL"}  ${name}: ${detail}`);
    }
  }
} finally {
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {}
  await sleep(1000);
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
  await rm(dir, { recursive: true, force: true });
}
console.log(failed ? `${failed} case(s) failed` : "all cases passed");
process.exitCode = failed ? 2 : 0;
