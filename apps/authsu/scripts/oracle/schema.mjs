// @ts-check
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * @typedef {{
 *   name: string;
 *   type: string;
 *   notnull: boolean;
 *   defaultValue: string | null;
 *   pk: number;
 *   hidden: number;
 * }} ColumnSchema
 *
 * @typedef {{
 *   table: string;
 *   from: string[];
 *   to: (string | null)[];
 *   onUpdate: string;
 *   onDelete: string;
 *   match: string;
 * }} ForeignKeySchema
 *
 * @typedef {{
 *   name: string | null;
 *   origin: string;
 *   unique: boolean;
 *   partial: boolean;
 *   columns: { seqno: number; name: string | null; desc: boolean; coll: string; key: boolean }[];
 *   sql: string | null;
 * }} IndexSchema
 *
 * @typedef {{
 *   name: string;
 *   withoutRowid: boolean;
 *   strict: boolean;
 *   autoincrement: boolean;
 *   columns: ColumnSchema[];
 *   foreignKeys: ForeignKeySchema[];
 *   deferrableForeignKeys: string[];
 *   indexes: IndexSchema[];
 *   checks: string[];
 * }} TableSchema
 *
 * @typedef {{
 *   name: string;
 *   sql: string;
 * }} ViewSchema
 *
 * @typedef {{
 *   name: string;
 *   table: string;
 *   sql: string;
 * }} TriggerSchema
 *
 * @typedef {{
 *   tables: TableSchema[];
 *   views: ViewSchema[];
 *   triggers: TriggerSchema[];
 * }} SchemaDump
 */

/**
 * Strip SQL line (`--`) and block (`/* ... *\/`) comments while preserving
 * single- and double-quoted literals verbatim.
 *
 * @param {string} sql
 * @returns {string}
 */
export function stripSqlComments(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Normalize SQL for structural comparison: strip comments, collapse
 * whitespace outside quoted strings, tighten punctuation around parens and
 * commas, and trim trailing semicolons.
 *
 * @param {string} sql
 * @returns {string}
 */
export function normalizeSql(sql) {
  const stripped = stripSqlComments(sql);
  /** @type {{ text: string; quoted: boolean }[]} */
  const tokens = [];
  let i = 0;

  while (i < stripped.length) {
    const ch = stripped[i];
    if (ch === "'" || ch === '"') {
      const end = skipQuoted(stripped, i);
      tokens.push({ text: stripped.slice(i, end), quoted: true });
      i = end;
      continue;
    }
    if (/\s/.test(ch)) {
      while (i < stripped.length && /\s/.test(stripped[i])) i += 1;
      tokens.push({ text: " ", quoted: false });
      continue;
    }
    let j = i;
    while (
      j < stripped.length &&
      stripped[j] !== "'" &&
      stripped[j] !== '"' &&
      !/\s/.test(stripped[j])
    ) {
      j += 1;
    }
    tokens.push({ text: stripped.slice(i, j), quoted: false });
    i = j;
  }

  let out = "";
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx];
    if (!token.quoted && token.text === " ") {
      const prev = tokens[idx - 1];
      const next = tokens[idx + 1];
      if (!prev || !next) continue;
      if (!prev.quoted && prev.text.endsWith("(")) continue;
      if (
        !next.quoted &&
        (next.text.startsWith(")") || next.text.startsWith(",") || next.text.startsWith(";"))
      ) {
        continue;
      }
      out += " ";
      continue;
    }
    out += token.text;
  }

  while (out.endsWith(";")) out = out.slice(0, -1).trimEnd();
  return out.trim();
}

/**
 * Strip comments and quoted literals so keyword regexes only inspect SQL code.
 *
 * @param {string} sql
 * @returns {string}
 */
function stripCommentsAndQuotes(sql) {
  const stripped = stripSqlComments(sql);
  let out = "";
  let i = 0;
  while (i < stripped.length) {
    const ch = stripped[i];
    if (ch === "'" || ch === '"') {
      out += " ";
      i = skipQuoted(stripped, i);
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Extract the top-level comma-separated clauses inside `CREATE TABLE ... (...)`.
 *
 * @param {string} createTableSql
 * @returns {string[]}
 */
function tableBodyClauses(createTableSql) {
  const cleaned = stripSqlComments(createTableSql);
  const openIdx = findOutsideQuotes(cleaned, "(");
  if (openIdx === -1) return [];

  let depth = 0;
  let closeIdx = -1;
  let i = openIdx;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === "'" || ch === '"') {
      i = skipQuoted(cleaned, i);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
    i += 1;
  }
  if (closeIdx === -1) return [];

  const body = cleaned.slice(openIdx + 1, closeIdx);
  /** @type {string[]} */
  const clauses = [];
  depth = 0;
  let start = 0;
  i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "'" || ch === '"') {
      i = skipQuoted(body, i);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      const clause = body.slice(start, i).trim();
      if (clause) clauses.push(clause);
      start = i + 1;
    }
    i += 1;
  }
  const tail = body.slice(start).trim();
  if (tail) clauses.push(tail);
  return clauses;
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function skipQuoted(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === quote) {
      if (text[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return text.length;
}

/**
 * @param {string} text
 * @param {string} target
 * @returns {number}
 */
function findOutsideQuotes(text, target) {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      i = skipQuoted(text, i);
      continue;
    }
    if (ch === target) return i;
    i += 1;
  }
  return -1;
}

/**
 * Read balanced `(...)` starting at `openIdx` (which must point to `(`).
 *
 * @param {string} text
 * @param {number} openIdx
 * @returns {number} index of matching `)`, or -1
 */
function findMatchingParen(text, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      i = skipQuoted(text, i);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Extract normalized CHECK constraints from a `CREATE TABLE` statement.
 * Column-level checks are labeled `<column>: CHECK (...)` and table-level
 * checks are labeled `CHECK (...)` or `<constraint_name>: CHECK (...)`.
 *
 * @param {string} createTableSql
 * @returns {string[]}
 */
export function extractChecks(createTableSql) {
  /** @type {string[]} */
  const checks = [];

  for (const clause of tableBodyClauses(createTableSql)) {
    const norm = normalizeSql(clause);
    const isTableConstraint =
      /^(?:CONSTRAINT\s+\S+\s+)?(?:PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY)\b/i.test(norm);

    if (isTableConstraint) {
      const match = /^(?:CONSTRAINT\s+(\S+)\s+)?CHECK\s*\(/i.exec(norm);
      if (!match) continue;
      const openIdx = norm.indexOf("(", match.index);
      const closeIdx = findMatchingParen(norm, openIdx);
      if (closeIdx === -1) continue;
      const expr = norm.slice(openIdx, closeIdx + 1);
      checks.push(match[1] ? `${match[1]}: CHECK${expr}` : `CHECK${expr}`);
      continue;
    }

    const colMatch = /^(\S+)\s+/.exec(norm);
    const colName = colMatch ? colMatch[1] : "";
    const checkRe = /\b(?:CONSTRAINT\s+(\S+)\s+)?CHECK\s*\(/gi;
    let m;
    while ((m = checkRe.exec(norm)) !== null) {
      if (isInsideQuotes(norm, m.index)) continue;
      const openIdx = norm.indexOf("(", m.index);
      const closeIdx = findMatchingParen(norm, openIdx);
      if (closeIdx === -1) continue;
      const expr = norm.slice(openIdx, closeIdx + 1);
      const label = m[1] ? `${colName} (${m[1]})` : colName;
      checks.push(`${label}: CHECK${expr}`);
      checkRe.lastIndex = closeIdx + 1;
    }
  }

  return checks.sort();
}

/**
 * Extract normalized `DEFERRABLE` foreign key clauses from a `CREATE TABLE`
 * statement, since SQLite's `PRAGMA foreign_key_list` omits deferrability.
 *
 * @param {string} createTableSql
 * @returns {string[]}
 */
export function extractDeferrableForeignKeys(createTableSql) {
  /** @type {string[]} */
  const out = [];
  for (const clause of tableBodyClauses(createTableSql)) {
    const norm = normalizeSql(clause);
    if (!/\bDEFERRABLE\b/i.test(norm)) continue;
    if (!/\bREFERENCES\b/i.test(norm)) continue;
    out.push(norm);
  }
  return out.sort();
}

/**
 * @param {string} text
 * @param {number} index
 * @returns {boolean}
 */
function isInsideQuotes(text, index) {
  let i = 0;
  while (i < index) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const end = skipQuoted(text, i);
      if (index < end) return true;
      i = end;
      continue;
    }
    i += 1;
  }
  return false;
}

/**
 * Quote a SQLite identifier safely for PRAGMA arguments.
 *
 * @param {string} ident
 * @returns {string}
 */
function quoteIdent(ident) {
  return `"${ident.replaceAll('"', '""')}"`;
}

/**
 * Open a fresh in-memory SQLite database with `foreign_keys = ON` and apply
 * every `*.sql` migration in `migrationsDir` in lexicographic order.
 *
 * @param {string} migrationsDir
 * @returns {DatabaseSync}
 */
export function loadMigrations(migrationsDir) {
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  if (files.length === 0) {
    throw new Error(`No .sql migrations found in ${migrationsDir}`);
  }

  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  try {
    for (const file of files) {
      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      db.exec(sql);
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/**
 * Produce a canonical, deterministic schema dump from an open SQLite database.
 *
 * @param {DatabaseSync} db
 * @returns {SchemaDump}
 */
export function dumpSchema(db) {
  const tableListRows =
    /** @type {{ name: string; type: string; wr: number; strict: number }[]} */ (
      db.prepare("PRAGMA table_list").all()
    );
  const tableMeta = new Map(tableListRows.map((row) => [row.name, row]));

  const masterRows =
    /** @type {{ type: string; name: string; tbl_name: string; sql: string | null }[]} */ (
      db
        .prepare(
          "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'view', 'trigger') ORDER BY type, name",
        )
        .all()
    );

  const indexSqlByName = new Map();
  for (const row of masterRows) {
    if (row.type === "index" && row.sql) {
      indexSqlByName.set(row.name, normalizeSql(row.sql));
    }
  }

  /** @type {TableSchema[]} */
  const tables = [];
  for (const row of masterRows) {
    if (row.type !== "table") continue;
    if (row.name.startsWith("sqlite_stat")) continue;

    const sql = row.sql ?? "";
    const meta = tableMeta.get(row.name);

    const colRows =
      /** @type {{ cid: number; name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number }[]} */ (
        db.prepare(`PRAGMA table_xinfo(${quoteIdent(row.name)})`).all()
      );
    const columns = colRows
      .map((col) => ({
        name: col.name,
        type: col.type.toUpperCase(),
        notnull: col.notnull === 1,
        defaultValue: col.dflt_value,
        pk: col.pk,
        hidden: col.hidden,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const fkRows =
      /** @type {{ id: number; seq: number; table: string; from: string; to: string | null; on_update: string; on_delete: string; match: string }[]} */ (
        db.prepare(`PRAGMA foreign_key_list(${quoteIdent(row.name)})`).all()
      );
    /** @type {Map<number, typeof fkRows>} */
    const fkGroups = new Map();
    for (const fk of fkRows) {
      const group = fkGroups.get(fk.id) ?? [];
      group.push(fk);
      fkGroups.set(fk.id, group);
    }
    const foreignKeys = [...fkGroups.values()]
      .map((group) => {
        group.sort((a, b) => a.seq - b.seq);
        const first = group[0];
        return {
          table: first.table,
          from: group.map((g) => g.from),
          to: group.map((g) => g.to),
          onUpdate: first.on_update,
          onDelete: first.on_delete,
          match: first.match,
        };
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    const idxRows =
      /** @type {{ seq: number; name: string; unique: number; origin: string; partial: number }[]} */ (
        db.prepare(`PRAGMA index_list(${quoteIdent(row.name)})`).all()
      );
    const indexes = idxRows
      .map((idx) => {
        const infoRows =
          /** @type {{ seqno: number; name: string | null; desc: number; coll: string; key: number }[]} */ (
            db.prepare(`PRAGMA index_xinfo(${quoteIdent(idx.name)})`).all()
          );
        const cols = infoRows
          .filter((info) => info.key === 1)
          .sort((a, b) => a.seqno - b.seqno)
          .map((info) => ({
            seqno: info.seqno,
            name: info.name,
            desc: info.desc === 1,
            coll: info.coll,
            key: info.key === 1,
          }));
        const isExplicit = idx.origin === "c";
        return {
          name: isExplicit ? idx.name : null,
          origin: idx.origin,
          unique: idx.unique === 1,
          partial: idx.partial === 1,
          columns: cols,
          sql: isExplicit ? (indexSqlByName.get(idx.name) ?? null) : null,
        };
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    tables.push({
      name: row.name,
      withoutRowid: meta ? meta.wr === 1 : false,
      strict: meta ? meta.strict === 1 : false,
      autoincrement: /\bAUTOINCREMENT\b/i.test(stripCommentsAndQuotes(sql)),
      columns,
      foreignKeys,
      deferrableForeignKeys: extractDeferrableForeignKeys(sql),
      indexes,
      checks: extractChecks(sql),
    });
  }
  tables.sort((a, b) => a.name.localeCompare(b.name));

  const views = masterRows
    .filter((row) => row.type === "view")
    .map((row) => ({ name: row.name, sql: normalizeSql(row.sql ?? "") }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const triggers = masterRows
    .filter((row) => row.type === "trigger")
    .map((row) => ({
      name: row.name,
      table: row.tbl_name,
      sql: normalizeSql(row.sql ?? ""),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return { tables, views, triggers };
}

/**
 * Apply all migrations in `migrationsDir` to a fresh in-memory database and
 * return its canonical schema dump.
 *
 * @param {string} migrationsDir
 * @returns {SchemaDump}
 */
export function dumpSchemaFromMigrations(migrationsDir) {
  const db = loadMigrations(migrationsDir);
  try {
    return dumpSchema(db);
  } finally {
    db.close();
  }
}

/**
 * Diff two canonical schema dumps. Returns an empty array when equal.
 *
 * @param {SchemaDump} expected
 * @param {SchemaDump} actual
 * @returns {string[]}
 */
export function diffSchemas(expected, actual) {
  /** @type {string[]} */
  const diffs = [];

  const expTables = new Map(expected.tables.map((t) => [t.name, t]));
  const actTables = new Map(actual.tables.map((t) => [t.name, t]));

  for (const name of [...new Set([...expTables.keys(), ...actTables.keys()])].sort()) {
    const exp = expTables.get(name);
    const act = actTables.get(name);
    if (!exp) {
      diffs.push(`table ${name}: unexpected table in actual schema`);
      continue;
    }
    if (!act) {
      diffs.push(`table ${name}: missing from actual schema`);
      continue;
    }

    if (exp.withoutRowid !== act.withoutRowid) {
      diffs.push(
        `table ${name}: withoutRowid expected=${exp.withoutRowid} actual=${act.withoutRowid}`,
      );
    }
    if (exp.strict !== act.strict) {
      diffs.push(`table ${name}: strict expected=${exp.strict} actual=${act.strict}`);
    }
    if (exp.autoincrement !== act.autoincrement) {
      diffs.push(
        `table ${name}: autoincrement expected=${exp.autoincrement} actual=${act.autoincrement}`,
      );
    }

    diffNamedList(diffs, `table ${name} column`, exp.columns, act.columns, (c) => c.name);
    diffSet(diffs, `table ${name} foreign key`, exp.foreignKeys, act.foreignKeys);
    diffSet(
      diffs,
      `table ${name} deferrable foreign key`,
      exp.deferrableForeignKeys,
      act.deferrableForeignKeys,
    );
    diffSet(diffs, `table ${name} index`, exp.indexes, act.indexes);
    diffSet(diffs, `table ${name} check`, exp.checks, act.checks);
  }

  diffNamedList(diffs, "view", expected.views, actual.views, (v) => v.name);
  diffNamedList(diffs, "trigger", expected.triggers, actual.triggers, (t) => t.name);

  return diffs;
}

/**
 * @template T
 * @param {string[]} diffs
 * @param {string} label
 * @param {T[]} expected
 * @param {T[]} actual
 * @param {(item: T) => string} keyOf
 */
function diffNamedList(diffs, label, expected, actual, keyOf) {
  const expMap = new Map(expected.map((item) => [keyOf(item), item]));
  const actMap = new Map(actual.map((item) => [keyOf(item), item]));
  for (const key of [...new Set([...expMap.keys(), ...actMap.keys()])].sort()) {
    const exp = expMap.get(key);
    const act = actMap.get(key);
    if (!exp) {
      diffs.push(`${label} ${key}: unexpected (${JSON.stringify(act)})`);
    } else if (!act) {
      diffs.push(`${label} ${key}: missing (${JSON.stringify(exp)})`);
    } else if (JSON.stringify(exp) !== JSON.stringify(act)) {
      diffs.push(
        `${label} ${key}: mismatch\n  expected: ${JSON.stringify(exp)}\n  actual:   ${JSON.stringify(act)}`,
      );
    }
  }
}

/**
 * @template T
 * @param {string[]} diffs
 * @param {string} label
 * @param {T[]} expected
 * @param {T[]} actual
 */
function diffSet(diffs, label, expected, actual) {
  const expSet = new Set(expected.map((item) => JSON.stringify(item)));
  const actSet = new Set(actual.map((item) => JSON.stringify(item)));
  for (const item of [...expSet].sort()) {
    if (!actSet.has(item)) diffs.push(`${label}: missing ${item}`);
  }
  for (const item of [...actSet].sort()) {
    if (!expSet.has(item)) diffs.push(`${label}: unexpected ${item}`);
  }
}
