import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { migrateObjectSchema } from "./object-sql-schema.mjs";

const MIGRATIONS = [
  {
    version: 1,
    name: "notes",
    statements: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)"],
  },
  { version: 2, name: "notes_body", statements: ["CREATE INDEX notes_body ON notes (body)"] },
];
const now = () => "2026-11-01T00:00:00.000Z";
const tables = (storage) =>
  storage
    .rows("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name")
    .map((row) => row.name);

test("migrations apply once, in order, and a rerun is a no-op", (t) => {
  const storage = sqliteObject(t);
  const options = { table: "notes_schema", migrations: MIGRATIONS, now };
  assert.equal(migrateObjectSchema(storage, options), 2);
  assert.equal(migrateObjectSchema(storage, options), 2);
  assert.deepEqual(
    storage.rows("SELECT version, name, applied_at FROM notes_schema ORDER BY version"),
    [
      { version: 1, name: "notes", applied_at: now() },
      { version: 2, name: "notes_body", applied_at: now() },
    ],
  );
  assert.deepEqual(tables(storage), ["notes", "notes_body", "notes_schema"]);
});

test("a failing migration rolls back its statements and its version row", (t) => {
  const storage = sqliteObject(t);
  const failing = [
    MIGRATIONS[0],
    {
      version: 2,
      name: "broken",
      statements: ["CREATE TABLE tags (id INTEGER PRIMARY KEY)", "INSERT INTO missing VALUES (1)"],
    },
  ];
  assert.throws(() =>
    migrateObjectSchema(storage, { table: "notes_schema", migrations: failing, now }),
  );
  assert.deepEqual(tables(storage), ["notes", "notes_schema"]);
  assert.equal(storage.rows("SELECT max(version) AS v FROM notes_schema")[0].v, 1);
  // The fixed chain resumes from version 1.
  assert.equal(
    migrateObjectSchema(storage, { table: "notes_schema", migrations: MIGRATIONS, now }),
    2,
  );
});

test("the schema table name must be a plain identifier", (t) => {
  const storage = sqliteObject(t);
  assert.throws(
    () => migrateObjectSchema(storage, { table: "x; DROP", migrations: [], now }),
    TypeError,
  );
});

test("the test double refuses transaction control in SQL text, as the object does", (t) => {
  const storage = sqliteObject(t);
  for (const query of [
    "BEGIN",
    " begin transaction",
    "COMMIT",
    "END",
    "ROLLBACK",
    "SAVEPOINT a",
    "RELEASE a",
  ])
    assert.throws(() => storage.sql.exec(query), /transactionSync/, query);
  // A trigger body's BEGIN is not transaction control.
  storage.sql.exec("CREATE TABLE a (x)");
  storage.sql.exec("CREATE TABLE b (x)");
  storage.sql.exec("CREATE TRIGGER a_ai AFTER INSERT ON a BEGIN INSERT INTO b VALUES (new.x); END");
  storage.sql.exec("INSERT INTO a VALUES (?)", 1);
  assert.equal(storage.sql.exec("SELECT count(*) AS n FROM b").one().n, 1);
});

test("transactionSync commits on return, rolls back on throw, and nests", (t) => {
  const storage = sqliteObject(t);
  const { sql } = storage;
  sql.exec("CREATE TABLE n (x INTEGER)");
  assert.equal(
    storage.transactionSync(() => {
      sql.exec("INSERT INTO n VALUES (1)");
      return "kept";
    }),
    "kept",
  );
  assert.throws(() =>
    storage.transactionSync(() => {
      sql.exec("INSERT INTO n VALUES (2)");
      throw new Error("abort");
    }),
  );
  storage.transactionSync(() => {
    sql.exec("INSERT INTO n VALUES (3)");
    assert.throws(() =>
      storage.transactionSync(() => {
        sql.exec("INSERT INTO n VALUES (4)");
        throw new Error("inner");
      }),
    );
  });
  assert.deepEqual(sql.exec("SELECT x FROM n ORDER BY x").toArray(), [{ x: 1 }, { x: 3 }]);
});

test("cursors: one() wants exactly one row, iteration and rowsWritten", (t) => {
  const { sql } = sqliteObject(t);
  sql.exec("CREATE TABLE n (x INTEGER)");
  assert.equal(sql.exec("INSERT INTO n SELECT value FROM json_each(?)", "[1,2,3]").rowsWritten, 3);
  assert.throws(() => sql.exec("SELECT x FROM n").one(), /exactly one/);
  assert.throws(() => sql.exec("SELECT x FROM n WHERE x > 9").one(), /exactly one/);
  assert.deepEqual(
    [...sql.exec("SELECT x FROM n ORDER BY x")].map((row) => row.x),
    [1, 2, 3],
  );
  assert.ok(sql.databaseSize > 0);
});
