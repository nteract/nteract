#!/usr/bin/env node
// Print the SQL that reads or changes Page quota rules (`pages_quota_rules` in
// a deployment's auth D1, the Worker's DB binding). The operator runs it with
// that deployment's own D1 tooling. See "Page quotas" in DEPLOYMENT.md.
//
// The SQL is built here from validated values. No argument reaches the SQL
// text: match values and notes travel as hex literals, limits as digits.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  QUOTA_RULE_LIMIT,
  RULE_KINDS,
  normalizeRuleMatch,
  validPageLimit,
} from "../worker/quota-rule-match.mjs";

/** The newest `pages_quota_schema` version this script knows: the last entry
 * of QUOTA_MIGRATIONS in worker/page-quota.mjs. A newer schema may change the
 * columns, so a write is safe only up to this version. */
export const QUOTA_SCHEMA_VERSION = 2;
export const NOTE_LIMIT = 200;
/** pageQuotaBounds.rulesMs in worker/page-quota.mjs. */
export const RULE_CACHE_MINUTES = 5;
/** The most rows of one kind a scan reads. The Worker reads at most
 * QUOTA_RULE_LIMIT in all, so a larger table is already broken. */
export const SCAN_LIMIT = 10_000;

export const USAGE = `Usage:
  node scripts/quota-rules.mjs check
  node scripts/quota-rules.mjs list
  node scripts/quota-rules.mjs get    principal|email|domain VALUE
  node scripts/quota-rules.mjs set    principal|email|domain VALUE LIMIT [--note TEXT] [--create-only]
  node scripts/quota-rules.mjs delete principal|email|domain VALUE [--rows FILE]

Prints SQL for the deployment's auth D1 (the Worker's DB binding). Nothing
runs: execute it with the deployment's own D1 tooling.

Options:
  --note TEXT       set: a note stored with the rule (at most ${NOTE_LIMIT} characters)
  --create-only     set: leave an existing rule for the same value unchanged
  --rows FILE       delete: the rows the preflight returned, as JSON. Without
                    it, delete prints only the preflight

LIMIT is a whole number from 0 to 10000. 0 pauses Page creation for the match.
Changes take effect within ${RULE_CACHE_MINUTES} minutes.`;

export class UsageError extends Error {
  name = "UsageError";
}
export class QuotaRulesError extends Error {
  name = "QuotaRulesError";
}

const COMMANDS = Object.freeze({ check: 0, list: 0, get: 2, set: 3, delete: 2 });
const FLAGS = new Set(["--create-only", "--help", "-h"]);
const VALUED = new Set(["--note", "--rows"]);

/** A rule match from the command line, normalized as the Worker compares it. */
export function parseRule(kind, value) {
  if (!RULE_KINDS.includes(kind))
    throw new UsageError(
      `Use a principal, email or domain rule. Unknown kind: ${JSON.stringify(kind)}`,
    );
  if (typeof value !== "string" || !value.isWellFormed())
    throw new UsageError(`The ${kind} is not well-formed text`);
  const normalized = normalizeRuleMatch(kind, value);
  if (!normalized)
    throw new UsageError(
      `${JSON.stringify(value)} is not a valid ${kind}, so no account could ever match it`,
    );
  return { kind, value: normalized };
}

export function parseLimit(text) {
  const limit = /^\d{1,6}$/.test(text ?? "") ? Number(text) : NaN;
  if (!validPageLimit(limit))
    throw new UsageError(
      `The limit is a whole number from 0 to 10000, not ${JSON.stringify(text ?? "")}`,
    );
  return limit;
}

export function parseNote(text) {
  if (text === undefined || text === "") return null;
  if (!text.isWellFormed() || text.includes("\0"))
    throw new UsageError("The note must be well-formed text without NUL characters");
  if ([...text].length > NOTE_LIMIT)
    throw new UsageError(`The note is longer than ${NOTE_LIMIT} characters`);
  return text;
}

export function parseArgs(argv) {
  let note;
  let rows;
  let createOnly = false;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals === -1 ? arg : arg.slice(0, equals);
    let value;
    if (VALUED.has(name)) {
      if (equals !== -1) value = arg.slice(equals + 1);
      else if (i + 1 < argv.length) value = argv[++i];
      else throw new UsageError(`${name} needs a value`);
    } else if (!FLAGS.has(name) || equals !== -1) {
      throw new UsageError(`Unknown option ${arg}`);
    }
    if (name === "--help" || name === "-h") return { command: "help" };
    if (name === "--note") note = value;
    else if (name === "--rows") rows = value;
    else if (name === "--create-only") createOnly = true;
  }
  const [command, ...rest] = positional;
  if (!command) throw new UsageError("Name a command: check, list, get, set or delete");
  if (!Object.hasOwn(COMMANDS, command)) throw new UsageError(`Unknown command ${command}`);
  if (rest.length !== COMMANDS[command])
    throw new UsageError(
      COMMANDS[command]
        ? `${command} takes principal|email|domain VALUE${command === "set" ? " LIMIT" : ""}`
        : `${command} takes no arguments`,
    );
  if (command !== "set" && (note !== undefined || createOnly))
    throw new UsageError("--note and --create-only apply only to set");
  if (command !== "delete" && rows !== undefined)
    throw new UsageError("--rows applies only to delete");
  const args = { command };
  if (COMMANDS[command]) args.rule = parseRule(rest[0], rest[1]);
  if (command === "set") {
    args.limit = parseLimit(rest[2]);
    args.note = parseNote(note);
    args.createOnly = createOnly;
  }
  if (command === "delete" && rows !== undefined) {
    if (!rows) throw new UsageError("--rows needs a file");
    args.rows = rows;
  }
  return args;
}

// --- SQL --------------------------------------------------------------------

const COLUMNS = "match_kind, match_value, page_limit, note, updated_at";

/** A TEXT literal whose SQL carries only hex digits. */
export function hexText(value) {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0"))
    throw new TypeError("hexText takes well-formed text without NUL");
  return `CAST(X'${Buffer.from(value, "utf8").toString("hex")}' AS TEXT)`;
}

function kindLiteral(kind) {
  if (!RULE_KINDS.includes(kind)) throw new TypeError(`Unknown rule kind ${kind}`);
  return `'${kind}'`;
}

const whereRule = ({ kind, value }) =>
  `match_kind = ${kindLiteral(kind)} AND match_value = ${hexText(value)}`;

/** Every stored row of one kind, in the order the Worker reads them. The
 * Worker normalizes stored values again, so a row stored as `Example.COM`
 * still matches `example.com`; only a scan finds every row that matches. */
const selectKind = (kind) =>
  `SELECT 'rule' AS r, ${COLUMNS} FROM pages_quota_rules WHERE match_kind = ${kindLiteral(kind)} ORDER BY match_value LIMIT ${SCAN_LIMIT + 1};`;

// D1 tooling can print every statement's rows as one stream, so each SELECT
// tags its rows with `r`. Every statement ends in ";", the last one included.
const statements = (...lines) => lines.join("\n") + "\n";

/** Both tables, the schema version and the rule count; with `rule`, every
 * stored row of its kind. A missing table fails with "no such table". */
export function checkSql(rule) {
  return statements(
    "SELECT 'table' AS r, name FROM sqlite_master WHERE type = 'table' AND name IN ('pages_quota_rules', 'pages_quota_schema') ORDER BY name;",
    "SELECT 'count' AS r, count(*) AS n FROM pages_quota_rules;",
    "SELECT 'schema' AS r, max(version) AS version FROM pages_quota_schema;",
    ...(rule ? [selectKind(rule.kind)] : []),
  );
}

export function listSql() {
  return statements(
    `SELECT 'rule' AS r, ${COLUMNS} FROM pages_quota_rules ORDER BY match_kind, match_value LIMIT ${QUOTA_RULE_LIMIT + 1};`,
  );
}

export const getSql = (rule) => statements(selectKind(rule.kind));

/** Upsert one rule and read it back in the same transaction. A new rule is
 * added only while the table holds fewer than QUOTA_RULE_LIMIT rows, because
 * the Worker ignores every rule past that. With `createOnly`, a stored row
 * with the same canonical value is left unchanged. */
export function setSql({ rule, limit, note = null, now, createOnly = false }) {
  if (!validPageLimit(limit)) throw new TypeError("Invalid page limit");
  if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError("Invalid timestamp");
  const conflict = createOnly
    ? "ON CONFLICT (match_kind, match_value) DO NOTHING;"
    : "ON CONFLICT (match_kind, match_value) DO UPDATE SET page_limit = excluded.page_limit, note = excluded.note, updated_at = excluded.updated_at;";
  return statements(
    `INSERT INTO pages_quota_rules (${COLUMNS})`,
    `SELECT ${kindLiteral(rule.kind)}, ${hexText(rule.value)}, ${limit}, ${note === null ? "NULL" : hexText(note)}, ${now}`,
    `WHERE (SELECT count(*) FROM pages_quota_rules) < ${QUOTA_RULE_LIMIT} OR EXISTS (SELECT 1 FROM pages_quota_rules WHERE ${whereRule(rule)})`,
    conflict,
    selectKind(rule.kind),
  );
}

/** Delete exactly the stored `rows` (from matchingRows), each fenced by the
 * `updated_at` the preflight read, so a row changed since then survives and
 * shows up in the read-back. */
export function deleteSql(rule, rows) {
  if (!rows?.length) throw new TypeError("deleteSql needs the stored rows to delete");
  const fences = rows.map((row) => {
    if (row.match_kind !== rule.kind || typeof row.match_value !== "string")
      throw new TypeError("deleteSql takes rows of the rule's kind");
    if (!Number.isSafeInteger(row.updated_at))
      throw new QuotaRulesError(
        `The row stored as ${JSON.stringify(row.match_value)} has no integer updated_at, so it can't be deleted safely; fix it by hand`,
      );
    return `(match_value = ${hexText(row.match_value)} AND updated_at = ${row.updated_at})`;
  });
  return statements(
    `DELETE FROM pages_quota_rules WHERE match_kind = ${kindLiteral(rule.kind)} AND (${fences.join(" OR ")});`,
    "SELECT 'deleted' AS r, changes() AS n;",
    selectKind(rule.kind),
  );
}

/** The stored rows the Worker resolves as `rule`, in the order it applies
 * them (worker/page-quota.mjs ruleSet): by updated_at, the last one winning. */
export function matchingRows(rows, rule) {
  return rows
    .filter(
      (row) =>
        row.match_kind === rule.kind &&
        normalizeRuleMatch(row.match_kind, row.match_value) === rule.value,
    )
    .sort((a, b) => (a.updated_at ?? 0) - (b.updated_at ?? 0));
}

/** The row whose limit the Worker uses, or null. */
export function effectiveRow(matches) {
  return (
    matches.findLast((row) => Number.isSafeInteger(row.page_limit) && row.page_limit >= 0) ?? null
  );
}

// --- Output -----------------------------------------------------------------

const describe = ({ kind, value }) => `${kind} rule for ${value}`;

/** One stored row, flagged when the Worker reads it differently. */
export function formatRule(row, { shadowed = false } = {}) {
  const note = row.note === null || row.note === undefined ? "" : `  note: ${row.note}`;
  const at = Number.isSafeInteger(row.updated_at) ? new Date(row.updated_at).toISOString() : "?";
  const normalized = normalizeRuleMatch(row.match_kind, row.match_value);
  const flags = [];
  if (normalized === null) flags.push("never matches");
  else if (normalized !== row.match_value)
    flags.push(`not canonical: the Worker reads it as ${normalized}`);
  if (shadowed) flags.push("shadowed by a newer row");
  const caveat = flags.length ? `  (${flags.join("; ")})` : "";
  return `${row.match_kind}\t${JSON.stringify(row.match_value)}\t${row.page_limit}\t${at}${note}${caveat}`;
}

function formatMatches(matches) {
  const winner = effectiveRow(matches);
  return matches.map((row) => formatRule(row, { shadowed: matches.length > 1 && row !== winner }));
}

/** Rows from the preflight's output: a JSON array of rows, or of result sets
 * that each hold their rows in `results`. Rows of other statements, which
 * carry no `match_kind`, are ignored by matchingRows. */
export function parseStoredRows(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new QuotaRulesError("The rows file is not JSON");
  }
  if (!Array.isArray(value))
    throw new QuotaRulesError("The rows file holds a JSON array of rows or of result sets");
  const rows = value.flatMap((entry) => (Array.isArray(entry?.results) ? entry.results : [entry]));
  if (rows.some((row) => row === null || typeof row !== "object" || Array.isArray(row)))
    throw new QuotaRulesError("Each row in the rows file must be a JSON object");
  const rules = rows.filter((row) => row.r === "rule" || row.match_kind !== undefined);
  if (rules.length > SCAN_LIMIT)
    throw new QuotaRulesError(
      `More than ${SCAN_LIMIT} stored rules of one kind: too many to search safely. Trim the table by hand.`,
    );
  return rules;
}

/** What the preflight must show before the write runs. Only a `set` can add a
 * row, so only a `set` depends on the rule count. */
function preflightConditions({ command, rule }) {
  const oldest = rule.kind === "principal" ? 2 : 1;
  const version =
    oldest === QUOTA_SCHEMA_VERSION
      ? `schema version ${oldest}`
      : `a schema version from ${oldest} to ${QUOTA_SCHEMA_VERSION}`;
  return [
    "Run the write only if the preflight shows:",
    "  - both pages_quota_rules and pages_quota_schema;",
    `  - ${version}${command === "set" ? ";" : "."}`,
    ...(command === "set"
      ? [`  - fewer than ${QUOTA_RULE_LIMIT} rules, or a stored row for this rule.`]
      : []),
  ];
}

/** The statements for one command, as text: each under a `-- name` line, then
 * what the operator needs to know before running a write. A delete removes
 * exactly the stored rows its preflight found, so its write needs those
 * `stored` rows; without them it prints the preflight only. */
export function plan(args, now, stored) {
  const { command, rule } = args;
  const sections = [];
  const notes = [];
  if (command === "check") sections.push(["check", checkSql()]);
  if (command === "list") sections.push(["list", listSql()]);
  if (command === "get") sections.push(["get", getSql(rule)]);
  if (command === "set") {
    const { limit, note, createOnly } = args;
    sections.push(
      ["preflight", checkSql(rule)],
      ["write", setSql({ rule, limit, note, now, createOnly })],
    );
    notes.push(...preflightConditions(args));
  }
  if (command === "delete") {
    sections.push(["preflight", checkSql(rule)]);
    const matches = stored && matchingRows(stored, rule);
    if (!matches)
      notes.push(
        "Run the preflight, save its rows as JSON, and pass them with --rows FILE to print the delete.",
      );
    else if (!matches.length)
      notes.push(`No ${describe(rule)} is in the rows. The delete has nothing to remove.`);
    else {
      sections.push(["write", deleteSql(rule, matches)]);
      notes.push(
        "The delete removes these stored rows:",
        ...formatMatches(matches).map((line) => `  ${line}`),
        "",
        ...preflightConditions(args),
      );
    }
  }
  return [...sections.flatMap(([name, sql]) => [`-- ${name}`, sql.trimEnd(), ""]), ...notes]
    .join("\n")
    .trimEnd();
}

function readRows(file, readFile) {
  let text;
  try {
    text = readFile(file);
  } catch (error) {
    throw new QuotaRulesError(`Can't read ${file}: ${error.message}`);
  }
  return parseStoredRows(text);
}

export function main(
  argv,
  {
    now = Date.now,
    readFile = (file) => readFileSync(file, "utf8"),
    out = console.log,
    err = console.error,
  } = {},
) {
  try {
    const args = parseArgs(argv);
    if (args.command === "help") {
      out(USAGE);
      return 0;
    }
    const stored = args.rows === undefined ? undefined : readRows(args.rows, readFile);
    out(plan(args, now(), stored));
    return 0;
  } catch (error) {
    if (!(error instanceof UsageError || error instanceof QuotaRulesError)) throw error;
    err(error.message);
    if (error instanceof QuotaRulesError) return 1;
    err(`\n${USAGE}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2));
