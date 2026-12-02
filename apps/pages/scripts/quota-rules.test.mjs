import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import * as pageQuota from "../worker/page-quota.mjs";
import * as shared from "../worker/quota-rule-match.mjs";
import {
  QUOTA_SCHEMA_VERSION,
  RULE_CACHE_MINUTES,
  UsageError,
  checkSql,
  deleteSql,
  getSql,
  hexText,
  listSql,
  main,
  parseArgs,
  parseLimit,
  parseRule,
  parseStoredRows,
  plan,
  setSql,
} from "./quota-rules.mjs";

const NOW = 1_800_000_000_000;

/** A migrated quota table in real SQLite. */
async function quotaDb(t) {
  const db = sqliteD1(t, "quota-rules-").open();
  await pageQuota.migrateQuotaRules(db);
  return db;
}

/** Run printed SQL as one transaction and return every row, as D1 tooling
 * that streams all statements' rows would. */
function execute(db, sql) {
  const rows = [];
  db.sqlite.exec("BEGIN");
  try {
    for (const statement of sql.split(/;\n/).filter((part) => part.trim()))
      for (const row of db.sqlite.prepare(statement).all()) rows.push({ ...row });
    db.sqlite.exec("COMMIT");
  } catch (error) {
    db.sqlite.exec("ROLLBACK");
    throw error;
  }
  return rows;
}

/** Run the script and capture what it prints. */
function run(argv, { files = {} } = {}) {
  const out = [];
  const err = [];
  const code = main(argv, {
    now: () => NOW,
    readFile: (file) => {
      if (!Object.hasOwn(files, file)) throw new Error("ENOENT");
      return files[file];
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, text: out.join("\n"), err: err.join("\n") };
}

/** The SQL under `-- name` in printed output, through its last ";". */
function section(text, name) {
  const match = new RegExp(`^-- ${name}\\n([^]*?;)\\n(?:\\n|$)`, "m").exec(text);
  assert.ok(match, `no ${name} section in:\n${text}`);
  return match[1] + "\n";
}

const decodeHex = (sql) =>
  [...sql.matchAll(/X'([0-9a-f]*)'/g)].map(([, hex]) => Buffer.from(hex, "hex").toString("utf8"));

// --- Normalization parity ----------------------------------------------------

test("the Worker and the script share one normalization and one limit check", () => {
  for (const name of ["normalizeRuleMatch", "validPageLimit", "MAX_PAGE_QUOTA", "QUOTA_RULE_LIMIT"])
    assert.equal(pageQuota[name], shared[name], name);
  const maxVersion = Math.max(...pageQuota.QUOTA_MIGRATIONS.map((m) => m.version));
  assert.equal(QUOTA_SCHEMA_VERSION, maxVersion);
  assert.equal(RULE_CACHE_MINUTES * 60_000, pageQuota.pageQuotaBounds.rulesMs);
});

test("the script stores each value as the Worker's normalization reads it", () => {
  const inputs = [
    ["principal", "user:issuer:CaseSensitive"],
    ["principal", "user without namespace"],
    ["email", " Someone@Example.com "],
    ["email", "O'Brien+Pages@Example.COM"],
    ["email", "zoë@example.com"],
    ["email", "a@b@example.com"],
    ["email", "no-at-sign.example.com"],
    ["email", "user@exämple.com"],
    ["email", "user@-bad.example.com"],
    ["email", "with space@example.com"],
    ["domain", " Anaconda.COM "],
    ["domain", "@anaconda.com"],
    ["domain", "anaconda..com"],
    ["domain", "*.anaconda.com"],
    ["domain", "exämple.com"],
    ["domain", "a".repeat(64) + ".com"],
  ];
  for (const [kind, input] of inputs) {
    const expected = pageQuota.normalizeRuleMatch(kind, input);
    if (expected === null) assert.throws(() => parseRule(kind, input), UsageError, input);
    else assert.deepEqual(parseRule(kind, input), { kind, value: expected }, input);
  }
});

test("a rule the script prints is the rule the Worker resolves", async (t) => {
  const db = await quotaDb(t);
  const set = (...argv) => {
    const result = run(["set", ...argv]);
    assert.equal(result.code, 0, result.err);
    execute(db, section(result.text, "write"));
  };
  set("email", "O'Brien+Pages@Example.COM", "251");
  set("email", "zoë@example.com", "7");
  set("principal", "user:test:CaseSensitive", "1000");
  assert.deepEqual(
    await pageQuota.resolvePageQuota(
      { DB: db },
      { principal: "user:test:CaseSensitive", credentialKind: "oauth" },
      NOW,
    ),
    { limit: 1000, source: "principal" },
  );
  pageQuota.resetPageQuotaCache(db);
  set("domain", " Anaconda.COM ", "0");
  const env = { DB: db };
  const identity = (verifiedEmail) => ({
    principal: `user:test:${verifiedEmail}`,
    credentialKind: "api-key",
    canWrite: true,
    expiresAt: NOW + 60_000,
    verifiedEmail,
  });
  for (const [email, expected] of [
    ["o'brien+pages@example.com", { limit: 251, source: "email" }],
    [" O'BRIEN+PAGES@EXAMPLE.COM", { limit: 251, source: "email" }],
    ["zoë@example.com", { limit: 7, source: "email" }],
    ["someone@anaconda.com", { limit: 0, source: "domain" }],
    ["someone@example.com", { limit: 250, source: "default" }],
  ])
    assert.deepEqual(await pageQuota.resolvePageQuota(env, identity(email), NOW), expected, email);
});

// --- SQL building -------------------------------------------------------------

test("values reach the SQL only as hex", (t) => {
  const tricky = [
    "o'brien@example.com",
    "note; DROP TABLE pages_quota_rules; --",
    "café ☕ 𝄞 '\"`$(x)",
    "line\nbreak\ttab\r\u0007",
    "",
  ];
  const { sqlite } = sqliteD1(t, "quota-hex-").open();
  for (const value of tricky) {
    const literal = hexText(value);
    assert.match(literal, /^CAST\(X'[0-9a-f]*' AS TEXT\)$/);
    assert.equal(sqlite.prepare(`SELECT ${literal} AS v, typeof(${literal}) AS t`).get().v, value);
    assert.equal(sqlite.prepare(`SELECT typeof(${literal}) AS t`).get().t, "text");
  }
  assert.throws(() => hexText("nul\0byte"), TypeError);
  assert.throws(() => hexText("lone \ud800 surrogate"), TypeError);
  assert.throws(() => hexText(42), TypeError);
});

test("statements carry only fixed literals, digits and hex", () => {
  const rule = { kind: "email", value: "o'brien+x@example.com" };
  const note = 'it\'s; -- "quoted" ☕';
  const fixed = new Set([
    "'email'",
    "'domain'",
    "'rule'",
    "'table'",
    "'schema'",
    "'count'",
    "'deleted'",
    "'pages_quota_rules'",
    "'pages_quota_schema'",
  ]);
  const sqls = [
    checkSql(rule),
    listSql(),
    getSql(rule),
    setSql({ rule, limit: 251, note, now: NOW }),
    setSql({ rule, limit: 0, note: null, now: NOW, createOnly: true }),
    deleteSql(rule, [
      { match_kind: "email", match_value: rule.value, updated_at: NOW },
      { match_kind: "email", match_value: " O'Brien+X@Example.com", updated_at: 1 },
    ]),
  ];
  for (const sql of sqls) {
    assert.ok(!/o'brien/i.test(sql) && !sql.includes("it's"), sql);
    for (const [literal] of sql.replaceAll(/X'[0-9a-f]*'/g, "X").matchAll(/'[^']*'/g))
      assert.ok(fixed.has(literal), `${literal} in ${sql}`);
    // Every statement ends in ";", the last one included.
    assert.ok(sql.endsWith(";\n"), sql);
    for (const statement of sql.split(/;\n/).filter((part) => part.trim()))
      assert.ok(!statement.includes(";"), statement);
  }
  const set = setSql({ rule, limit: 251, note, now: NOW });
  assert.deepEqual(decodeHex(set), [rule.value, note, rule.value]);
  assert.match(set, /FROM pages_quota_rules WHERE match_kind = 'email' ORDER BY match_value/);
  assert.match(
    sqls.at(-1),
    new RegExp(
      `^DELETE FROM pages_quota_rules WHERE match_kind = 'email' AND \\(\\(match_value = CAST\\(X'[0-9a-f]+' AS TEXT\\) AND updated_at = ${NOW}\\) OR \\(match_value = CAST\\(X'[0-9a-f]+' AS TEXT\\) AND updated_at = 1\\)\\);\n`,
    ),
  );
  assert.throws(() => deleteSql(rule, []), TypeError);
  assert.throws(
    () => deleteSql(rule, [{ match_kind: "domain", match_value: "x.io", updated_at: 1 }]),
    TypeError,
  );
  assert.throws(
    () => deleteSql(rule, [{ match_kind: "email", match_value: rule.value, updated_at: "1" }]),
    /no integer updated_at/,
  );
  assert.match(set, /DO UPDATE SET page_limit = excluded.page_limit/);
  assert.match(setSql({ rule, limit: 1, now: NOW, createOnly: true }), /DO NOTHING;/);
  assert.doesNotMatch(setSql({ rule, limit: 1, now: NOW, createOnly: true }), /DO UPDATE/);
  assert.match(set, new RegExp(`, 251, CAST\\(X'[0-9a-f]+' AS TEXT\\), ${NOW}\n`));
  for (const limit of [-1, 1.5, 10_001, "5", NaN])
    assert.throws(() => setSql({ rule, limit, now: NOW }), TypeError, String(limit));
  assert.throws(() => setSql({ rule, limit: 1, now: 0 }), TypeError);
  assert.throws(() => getSql({ kind: "phone", value: "x" }), TypeError);
});

test("the SQL runs on the real schema: upsert, create-only, the rule cap and delete", async (t) => {
  const db = await quotaDb(t);
  const rows = (sql) => execute(db, sql);
  const rule = { kind: "email", value: "o'brien@example.com" };
  const note = "café; DROP TABLE x; --";
  assert.deepEqual(rows(checkSql(rule)), [
    { r: "table", name: "pages_quota_rules" },
    { r: "table", name: "pages_quota_schema" },
    { r: "count", n: 0 },
    { r: "schema", version: 2 },
  ]);
  const row = (limit, rowNote, updated) => ({
    r: "rule",
    match_kind: "email",
    match_value: rule.value,
    page_limit: limit,
    note: rowNote,
    updated_at: updated,
  });
  assert.deepEqual(rows(setSql({ rule, limit: 251, note, now: NOW })), [row(251, note, NOW)]);
  assert.deepEqual(rows(setSql({ rule, limit: 5, now: NOW + 1, createOnly: true })), [
    row(251, note, NOW),
  ]);
  assert.deepEqual(rows(setSql({ rule, limit: 0, now: NOW + 2 })), [row(0, null, NOW + 2)]);
  assert.deepEqual(rows(getSql(rule)), [row(0, null, NOW + 2)]);
  assert.deepEqual(rows(listSql()), [row(0, null, NOW + 2)]);
  // The delete is fenced by updated_at: a stale fence deletes nothing.
  const stale = { match_kind: "email", match_value: rule.value, updated_at: NOW };
  assert.deepEqual(rows(deleteSql(rule, [stale])), [{ r: "deleted", n: 0 }, row(0, null, NOW + 2)]);
  const fresh = { ...stale, updated_at: NOW + 2 };
  assert.deepEqual(rows(deleteSql(rule, [fresh])), [{ r: "deleted", n: 1 }]);
  assert.deepEqual(rows(deleteSql(rule, [fresh])), [{ r: "deleted", n: 0 }]);

  // At QUOTA_RULE_LIMIT rows a new rule is refused, and an existing one still updates.
  const insert = db.sqlite.prepare(
    "INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES ('domain', ?, 1, 1)",
  );
  for (let i = 0; i < shared.QUOTA_RULE_LIMIT; i++) insert.run(`d${i}.example`);
  assert.deepEqual(rows(setSql({ rule, limit: 9, now: NOW })), []);
  const existing = { kind: "domain", value: "d0.example" };
  const updated = rows(setSql({ rule: existing, limit: 9, now: NOW }));
  assert.equal(updated.length, shared.QUOTA_RULE_LIMIT);
  assert.equal(updated.find((r) => r.match_value === "d0.example").page_limit, 9);
});

// --- Arguments ----------------------------------------------------------------

test("arguments are validated before anything is built", () => {
  assert.deepEqual(parseArgs(["set", "email", " A@Example.com ", "251", "--note", "hi"]), {
    command: "set",
    rule: { kind: "email", value: "a@example.com" },
    limit: 251,
    note: "hi",
    createOnly: false,
  });
  assert.deepEqual(parseArgs(["delete", "domain", "X.io", "--rows=rows.json"]), {
    command: "delete",
    rule: { kind: "domain", value: "x.io" },
    rows: "rows.json",
  });
  assert.deepEqual(parseArgs(["delete", "domain", "x.io"]), {
    command: "delete",
    rule: { kind: "domain", value: "x.io" },
  });
  assert.deepEqual(parseArgs(["check", "--help"]), { command: "help" });
  assert.equal(
    parseArgs(["get", "email", "--", "-lead@example.com"]).rule.value,
    "-lead@example.com",
  );
  assert.equal(parseLimit("0"), 0);
  assert.equal(parseLimit("10000"), 10_000);
  for (const limit of ["-1", "1e3", "12.5", " 5", "0x10", "+5", "", "10001", "ten", undefined])
    assert.throws(() => parseLimit(limit), UsageError, String(limit));
  for (const argv of [
    [],
    ["drop"],
    ["check", "extra"],
    ["get", "email"],
    ["set", "email", "a@example.com"],
    ["set", "phone", "555", "1"],
    ["set", "email", "not an email", "1"],
    ["set", "domain", "@example.com", "1"],
    ["set", "email", "a@example.com", "-1"],
    ["set", "email", "a@example.com", "1", "--note", "x".repeat(201)],
    ["set", "email", "a@example.com", "1", "--note", "nul\0"],
    ["set", "email", "a@example.com", "1", "--rows", "rows.json"],
    ["get", "email", "a@example.com", "--note", "x"],
    ["delete", "email", "a@example.com", "--create-only"],
    ["delete", "email", "a@example.com", "--rows="],
    ["delete", "email", "a@example.com", "--rows"],
    ["list", "--sql", "SELECT 1"],
    ["list", "--create-only=yes"],
    ["list", "--target", "example"],
    ["list", "--dry-run"],
  ])
    assert.throws(() => parseArgs(argv), UsageError, JSON.stringify(argv));
  assert.equal(
    parseArgs(["set", "email", "a@example.com", "1", "--note", "☕".repeat(200)]).note.length,
    200,
  );
});

test("a usage error prints the usage and exits 2", () => {
  const result = run(["set", "email", "a@example.com"]);
  assert.equal(result.code, 2);
  assert.match(result.err, /set takes principal\|email\|domain VALUE LIMIT\n\nUsage:/);
  const help = run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.text, /^Usage:\n {2}node scripts\/quota-rules\.mjs check\n/);
});

// --- Printed output ---------------------------------------------------------------

test("read commands print one statement each", () => {
  assert.equal(run(["check"]).text, `-- check\n${checkSql().trimEnd()}`);
  assert.equal(run(["list"]).text, `-- list\n${listSql().trimEnd()}`);
  assert.equal(
    run(["get", "email", "Lead@Example.com"]).text,
    `-- get\n${getSql({ kind: "email", value: "lead@example.com" }).trimEnd()}`,
  );
});

test("set prints the preflight and the write apart, with the conditions between them", () => {
  const argv = ["set", "email", "O'Brien@Example.com", "251", "--note", "it's ☕"];
  const { code, text } = run(argv);
  assert.equal(code, 0);
  const args = parseArgs(argv);
  assert.equal(text, plan(args, NOW));
  assert.equal(
    text,
    [
      "-- preflight",
      checkSql(args.rule).trimEnd(),
      "",
      "-- write",
      setSql({ ...args, now: NOW }).trimEnd(),
      "",
      "Run the write only if the preflight shows:",
      "  - both pages_quota_rules and pages_quota_schema;",
      "  - a schema version from 1 to 2;",
      "  - fewer than 1000 rules, or a stored row for this rule.",
    ].join("\n"),
  );
  assert.ok(!text.includes("o'brien") && !text.includes("it's"));
  assert.match(run(["set", "principal", "user:example:42", "1"]).text, /- schema version 2;/);
  assert.match(
    section(run(["set", "email", "a@example.com", "1", "--create-only"]).text, "write"),
    /DO NOTHING;\n/,
  );
});

test("delete prints its preflight, and the fenced write once it has the preflight's rows", async (t) => {
  const db = await quotaDb(t);
  // Rows written by hand. The Worker reads all three as example.com, and the
  // newest valid one wins.
  db.sqlite
    .exec(`INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES
    ('domain', 'Example.COM', 0, ${NOW}),
    ('domain', ' example.com ', 7, ${NOW - 10}),
    ('domain', 'example.org', 9, 1),
    ('email', 'Lead@Example.com', 11, 1)`);
  const env = { DB: db };
  const identity = {
    principal: "user:test:x",
    credentialKind: "api-key",
    canWrite: true,
    expiresAt: NOW + 60_000,
    verifiedEmail: "someone@example.com",
  };
  assert.deepEqual(await pageQuota.resolvePageQuota(env, identity, NOW), {
    limit: 0,
    source: "domain",
  });
  pageQuota.resetPageQuotaCache(db);

  const first = run(["delete", "domain", "Example.COM"]);
  assert.equal(first.code, 0);
  const preflight = section(first.text, "preflight");
  assert.equal(preflight, checkSql({ kind: "domain", value: "example.com" }));
  assert.doesNotMatch(first.text, /-- write/);
  assert.match(first.text, /pass them with --rows FILE to print the delete\.$/);

  // The operator saves the preflight's rows. Both shapes D1 tooling prints are read.
  const stored = execute(db, preflight);
  for (const json of [
    JSON.stringify(stored),
    JSON.stringify([{ results: stored.slice(0, 3) }, { results: stored.slice(3) }]),
  ]) {
    const second = run(["delete", "domain", "example.com", "--rows", "rows.json"], {
      files: { "rows.json": json },
    });
    assert.equal(second.code, 0, second.err);
    assert.equal(section(second.text, "preflight"), preflight);
    assert.match(
      second.text,
      /The delete removes these stored rows:\n {2}domain\t" example\.com "\t7\t.*\(not canonical: the Worker reads it as example\.com; shadowed by a newer row\)\n {2}domain\t"Example\.COM"\t0\t[^\n]*not canonical[^\n]*\n\nRun the write only if the preflight shows:/,
    );
    assert.doesNotMatch(second.text, /example\.org/);
    // Only a set can add a row, so a delete's conditions leave the rule count out.
    assert.ok(second.text.endsWith("  - a schema version from 1 to 2."), second.text);
  }
  const write = section(
    run(["delete", "domain", "example.com", "--rows", "rows.json"], {
      files: { "rows.json": JSON.stringify(stored) },
    }).text,
    "write",
  );
  assert.deepEqual(execute(db, write).slice(0, 1), [{ r: "deleted", n: 2 }]);
  assert.deepEqual(
    db.rows("SELECT match_kind, match_value FROM pages_quota_rules ORDER BY match_value"),
    [
      { match_kind: "email", match_value: "Lead@Example.com" },
      { match_kind: "domain", match_value: "example.org" },
    ],
  );
  assert.deepEqual(await pageQuota.resolvePageQuota(env, identity, NOW), {
    limit: 250,
    source: "default",
  });
});

test("a delete with no matching rows prints nothing to write", () => {
  const { code, text } = run(["delete", "domain", "z.io", "--rows", "rows.json"], {
    files: {
      "rows.json": JSON.stringify([
        { r: "table", name: "pages_quota_rules" },
        { r: "rule", match_kind: "domain", match_value: "y.io", page_limit: 1, updated_at: 1 },
      ]),
    },
  });
  assert.equal(code, 0);
  assert.doesNotMatch(text, /-- write/);
  assert.match(
    text,
    /No domain rule for z\.io is in the rows\. The delete has nothing to remove\.$/,
  );
});

test("a rows file that can't be read or isn't rows fails without printing", () => {
  for (const [files, message] of [
    [{}, /Can't read rows\.json/],
    [{ "rows.json": "not json" }, /not JSON/],
    [{ "rows.json": "{}" }, /JSON array/],
    [{ "rows.json": "[1]" }, /must be a JSON object/],
  ]) {
    const result = run(["delete", "domain", "x.io", "--rows", "rows.json"], { files });
    assert.equal(result.code, 1);
    assert.equal(result.text, "");
    assert.match(result.err, message);
  }
  const fence = run(["delete", "domain", "x.io", "--rows", "rows.json"], {
    files: {
      "rows.json": JSON.stringify([{ match_kind: "domain", match_value: "x.io", updated_at: "1" }]),
    },
  });
  assert.equal(fence.code, 1);
  assert.match(fence.err, /no integer updated_at/);
});

test("rows of other statements in the preflight's output are skipped", () => {
  const rule = {
    r: "rule",
    match_kind: "domain",
    match_value: "x.io",
    page_limit: 1,
    updated_at: 1,
  };
  assert.deepEqual(
    parseStoredRows(
      JSON.stringify([
        { r: "table", name: "pages_quota_rules" },
        { r: "count", n: 1 },
        { r: "schema", version: 2 },
        rule,
      ]),
    ),
    [rule],
  );
});
