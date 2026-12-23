// What request-path code asks of D1 once a deployment's schemas exist. D1 has
// one primary region, so every call is a round trip that may cross an ocean.
// A second binding over the same file stands for a new isolate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { oidcDatabase } from "@nteract/session";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { migrateSchema } from "./d1-schema.ts";
import worker from "./index.ts";
import { invitedProjects } from "./project-invitations.ts";

/** `db` as a binding that lists the SQL of every call in `sent`. */
function recorded(db) {
  const sent = [];
  const wrap = (sql, statement) => ({
    statement,
    bind: (...values) => wrap(sql, statement.bind(...values)),
    ...Object.fromEntries(
      ["first", "all", "run"].map((method) => [
        method,
        () => {
          sent.push(sql.trim());
          return statement[method]();
        },
      ]),
    ),
  });
  return {
    sent,
    prepare: (sql) => wrap(sql, db.prepare(sql)),
    batch: (statements) => {
      sent.push("BATCH");
      return db.batch(statements.map(({ statement }) => statement));
    },
  };
}
const reads = (sent) => sent.every((sql) => sql.startsWith("SELECT"));

const MIGRATIONS = [
  { version: 1, name: "notes", statements: ["CREATE TABLE notes (id INTEGER PRIMARY KEY)"] },
  { version: 2, name: "body", statements: ["ALTER TABLE notes ADD COLUMN body TEXT"] },
];

test("a current schema costs one read, and an old one runs only what it lacks", async (t) => {
  const file = sqliteD1(t);
  const migrate = (db, migrations = MIGRATIONS) =>
    migrateSchema(db, { table: "notes_schema", migrations });
  const first = file.open();
  assert.equal(await migrate(first, MIGRATIONS.slice(0, 1)), 1);

  const behind = recorded(file.open());
  assert.equal(await migrate(behind), 2);
  assert.deepEqual(behind.sent.slice(1), ["BATCH"]);
  assert.deepEqual(first.rows("SELECT version, name FROM notes_schema ORDER BY version"), [
    { version: 1, name: "notes" },
    { version: 2, name: "body" },
  ]);

  const current = recorded(file.open());
  assert.equal(await migrate(current), 2);
  assert.equal(current.sent.length, 1);
  assert.ok(reads(current.sent));
});

test("a D1 outage fails the schema check instead of passing for a new database", async (t) => {
  const db = sqliteD1(t).open();
  db.mode = "fail";
  await assert.rejects(
    migrateSchema(db, { table: "notes_schema", migrations: MIGRATIONS }),
    /injected D1 outage/,
  );
  db.mode = "ok";
  assert.deepEqual(db.rows("SELECT name FROM sqlite_master"), []);
});

const invitee = {
  principal: "user:anaconda:one",
  namespace: "user:anaconda",
  verifiedEmail: "one@example.com",
};

test("listing Projects reads invitations without writing a schema", async (t) => {
  const file = sqliteD1(t);
  const setup = file.open();
  assert.deepEqual(await invitedProjects({ DB: setup }, invitee), []);
  setup.sqlite
    .prepare("INSERT INTO pages_project_invitations VALUES (?, ?, ?, ?, ?)")
    .run("prj_1", "invite-1", invitee.verifiedEmail, invitee.namespace, Date.now() + 60_000);

  const DB = recorded(file.open());
  assert.deepEqual(await invitedProjects({ DB }, invitee), ["prj_1"]);
  assert.equal(DB.sent.length, 2, "a new isolate checks the version, then reads");
  assert.deepEqual(await invitedProjects({ DB }, invitee), ["prj_1"]);
  assert.equal(DB.sent.length, 3, "later listings only read");
  assert.ok(reads(DB.sent));
});

test("an invitations table from before the version table keeps its rows", async (t) => {
  const db = sqliteD1(t).open();
  db.sqlite.exec(`CREATE TABLE pages_project_invitations (
    project_id TEXT NOT NULL, invite_id TEXT NOT NULL, email TEXT NOT NULL,
    namespace TEXT NOT NULL, expires_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, invite_id))`);
  db.sqlite
    .prepare("INSERT INTO pages_project_invitations VALUES (?, ?, ?, ?, ?)")
    .run("prj_1", "invite-1", invitee.verifiedEmail, invitee.namespace, Date.now() + 60_000);
  assert.deepEqual(await invitedProjects({ DB: db }, invitee), ["prj_1"]);
});

const sessionEnv = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example",
  NOTEBOOK_CLOUD_OIDC_FLOW: "server",
  NOTEBOOK_CLOUD_OIDC_ISSUER: "https://issuer.example",
  NOTEBOOK_CLOUD_OIDC_CLIENT_ID: "oidc-client",
  NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE: "user:anaconda",
  NOTEBOOK_CLOUD_APP_SESSION_SECRET: "d1-round-trips-fixture-".repeat(3),
};
const starters = (env) =>
  worker.fetch(
    new Request("https://pages.example/api/starters", {
      headers: { cookie: `__Host-nteract_cloud_server_session=${"a".repeat(43)}` },
    }),
    env,
    { waitUntil() {} },
  );

test("the starters reach D1 only when the deployment wrote its own Markdown", async (t) => {
  const file = sqliteD1(t);
  await oidcDatabase({ DB: file.open() });
  const DB = recorded(file.open());
  const env = { ...sessionEnv, DB, PAGES_STARTERS: "meeting,decision" };
  const response = await starters(env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ id: "meeting" }, { id: "decision" }]);
  assert.deepEqual(DB.sent, []);

  // The cookie names no session, so the deployment's text stays back.
  const own = await starters({ ...env, PAGES_STARTER_MEETING_MARKDOWN: "# Ours" });
  assert.deepEqual(await own.json(), [{ id: "meeting" }, { id: "decision" }]);
  assert.ok(DB.sent.length > 0);
  assert.ok(reads(DB.sent));
});
