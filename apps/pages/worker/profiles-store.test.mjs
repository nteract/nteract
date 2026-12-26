import assert from "node:assert/strict";
import { test } from "node:test";
import { WRITER_LIMITS } from "../model/author.ts";
import { replicatedD1, sqliteD1 } from "../test/sqlite-d1.mjs";
import {
  PROFILE_NAMESPACE,
  profileSubjectKey,
  profilesReady,
  readProfiles,
  readProfilesByKeys,
  upsertProfile,
  upsertProfiles,
} from "./profiles-store.ts";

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
      sent.push(`BATCH(${statements.length})`);
      return db.batch(statements.map(({ statement }) => statement));
    },
  };
}

test("profileSubjectKey is deterministic, 32 lowercase hex chars, and isolates namespaces", async () => {
  const userKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:ada");
  const userKeyAgain = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:ada");
  const agentKey = await profileSubjectKey(PROFILE_NAMESPACE.AGENT, "user:kilo:ada");
  const orgKey = await profileSubjectKey(PROFILE_NAMESPACE.ORG, "user:kilo:ada");

  assert.match(userKey, /^[0-9a-f]{32}$/);
  assert.equal(userKey, userKeyAgain);
  assert.notEqual(userKey, agentKey);
  assert.notEqual(userKey, orgKey);
  assert.notEqual(agentKey, orgKey);
});

test("profilesReady is a single read-only check on an existing database", async (t) => {
  const file = sqliteD1(t);
  const first = file.open();
  await profilesReady(first);

  const warm = recorded(file.open());
  await profilesReady(warm);
  assert.equal(warm.sent.length, 1);
  assert.ok(warm.sent[0].startsWith("SELECT"));
});

test("upsertProfile inserts, keeps version stable on idempotent writes, and bumps version on changes", async (t) => {
  const db = sqliteD1(t).open();
  const key = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:ada");
  const avatar1 = "https://avatars.example/ada-1.png";
  const avatar2 = "https://avatars.example/ada-2.png";

  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "  Ada  ",
      imageUrl: avatar1,
    },
    1_000,
  );

  let found = await readProfiles(db, [
    { namespace: PROFILE_NAMESPACE.USER, subjectId: "user:kilo:ada" },
  ]);
  assert.deepEqual(found.get(key), {
    namespace: "user",
    subjectId: "user:kilo:ada",
    subjectKey: key,
    displayName: "Ada",
    imageUrl: avatar1,
    version: 1,
    updatedAt: 1_000,
  });

  // Idempotent re-upsert advances updatedAt without incrementing version.
  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "Ada",
      imageUrl: avatar1,
    },
    2_000,
  );
  found = await readProfilesByKeys(db, [key]);
  assert.equal(found.get(key)?.version, 1);
  assert.equal(found.get(key)?.updatedAt, 2_000);

  // Rename increments version.
  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "Ada Lovelace",
      imageUrl: avatar1,
    },
    3_000,
  );
  found = await readProfilesByKeys(db, [key]);
  assert.equal(found.get(key)?.displayName, "Ada Lovelace");
  assert.equal(found.get(key)?.version, 2);

  // Avatar change increments version.
  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      imageUrl: avatar2,
    },
    4_000,
  );
  found = await readProfilesByKeys(db, [key]);
  assert.equal(found.get(key)?.displayName, "Ada Lovelace");
  assert.equal(found.get(key)?.imageUrl, avatar2);
  assert.equal(found.get(key)?.version, 3);
});

test("undefined preserves existing fields, explicit null clears them, and invalid URLs never corrupt", async (t) => {
  const db = sqliteD1(t).open();
  const key = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:grace");
  const avatar = "https://avatars.example/grace.png";

  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:grace",
      displayName: "Grace Hopper",
      imageUrl: avatar,
    },
    1_000,
  );

  // Both undefined -> no change, no version bump.
  await upsertProfile(
    db,
    { namespace: PROFILE_NAMESPACE.USER, subjectId: "user:kilo:grace" },
    2_000,
  );
  let row = (await readProfilesByKeys(db, [key])).get(key);
  assert.equal(row?.displayName, "Grace Hopper");
  assert.equal(row?.imageUrl, avatar);
  assert.equal(row?.version, 1);

  // Invalid non-null imageUrl is treated as undefined (preserves existing, no version bump).
  for (const invalid of [
    "javascript:alert(1)",
    "http://avatars.example/grace.png",
    "https://127.0.0.1/grace.png",
    "https://user:pass@avatars.example/grace.png",
    "not-a-url",
  ]) {
    await upsertProfile(
      db,
      {
        namespace: PROFILE_NAMESPACE.USER,
        subjectId: "user:kilo:grace",
        imageUrl: invalid,
      },
      2_500,
    );
  }
  row = (await readProfilesByKeys(db, [key])).get(key);
  assert.equal(row?.imageUrl, avatar);
  assert.equal(row?.version, 1);

  // Explicit null clears imageUrl and increments version.
  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:grace",
      imageUrl: null,
    },
    3_000,
  );
  row = (await readProfilesByKeys(db, [key])).get(key);
  assert.equal(row?.displayName, "Grace Hopper");
  assert.equal(row?.imageUrl, null);
  assert.equal(row?.version, 2);

  // Clearing an already-null imageUrl does not increment version.
  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:grace",
      imageUrl: null,
    },
    3_500,
  );
  row = (await readProfilesByKeys(db, [key])).get(key);
  assert.equal(row?.version, 2);

  // Explicit null (and blank string) clears displayName and increments version.
  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:grace",
      displayName: "   ",
    },
    4_000,
  );
  row = (await readProfilesByKeys(db, [key])).get(key);
  assert.equal(row?.displayName, null);
  assert.equal(row?.version, 3);
});

test("displayName is truncated to WRITER_LIMITS.displayName without splitting surrogate pairs", async (t) => {
  const db = sqliteD1(t).open();
  const key = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:emoji");
  const overlong = `${"a".repeat(WRITER_LIMITS.displayName - 1)}😀tail`;

  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:emoji",
      displayName: overlong,
    },
    1_000,
  );

  const row = (await readProfilesByKeys(db, [key])).get(key);
  assert.equal(row?.displayName, "a".repeat(WRITER_LIMITS.displayName - 1));
  assert.ok((row?.displayName?.length ?? 0) <= WRITER_LIMITS.displayName);
});

test("stale updated_at writes are ignored", async (t) => {
  const db = sqliteD1(t).open();
  const key = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:ada");

  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "New Name",
      imageUrl: "https://avatars.example/new.png",
    },
    5_000,
  );

  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "Stale Name",
      imageUrl: null,
    },
    4_999,
  );

  const row = (await readProfilesByKeys(db, [key])).get(key);
  assert.equal(row?.displayName, "New Name");
  assert.equal(row?.imageUrl, "https://avatars.example/new.png");
  assert.equal(row?.version, 1);
  assert.equal(row?.updatedAt, 5_000);
});

test("upsertProfiles batches user and organizations into one D1 batch and chunks over 50", async (t) => {
  const file = sqliteD1(t);
  const setup = file.open();
  await profilesReady(setup);

  const db = recorded(file.open());
  await profilesReady(db);
  db.sent.length = 0;

  await upsertProfiles(
    db,
    [
      {
        namespace: PROFILE_NAMESPACE.USER,
        subjectId: "user:kilo:ada",
        displayName: "Ada",
        imageUrl: "https://avatars.example/ada.png",
      },
      { namespace: PROFILE_NAMESPACE.ORG, subjectId: "org_1", displayName: "Acme" },
      { namespace: PROFILE_NAMESPACE.ORG, subjectId: "org_2", displayName: "Beta" },
    ],
    1_000,
  );
  assert.deepEqual(db.sent, ["BATCH(3)"]);

  // 105 entries -> 3 batches (50, 50, 5).
  db.sent.length = 0;
  const many = Array.from({ length: 105 }, (_, i) => ({
    namespace: PROFILE_NAMESPACE.ORG,
    subjectId: `org_bulk_${i}`,
    displayName: `Org ${i}`,
  }));
  await upsertProfiles(db, many, 2_000);
  assert.deepEqual(db.sent, ["BATCH(50)", "BATCH(50)", "BATCH(5)"]);

  // Reading all 105 orgs batches by 99 (2 SELECT queries).
  db.sent.length = 0;
  const found = await readProfiles(
    db,
    many.map((m) => ({ namespace: m.namespace, subjectId: m.subjectId })),
  );
  assert.equal(found.size, 105);
  assert.equal(db.sent.length, 2);
});

test("readProfilesByKeys filters incrementally with knownVersions and ignores invalid keys", async (t) => {
  const db = sqliteD1(t).open();
  await upsertProfiles(
    db,
    [
      { namespace: PROFILE_NAMESPACE.USER, subjectId: "user:kilo:one", displayName: "One" },
      { namespace: PROFILE_NAMESPACE.USER, subjectId: "user:kilo:two", displayName: "Two" },
    ],
    1_000,
  );
  // Bump user two to version 2.
  await upsertProfile(
    db,
    { namespace: PROFILE_NAMESPACE.USER, subjectId: "user:kilo:two", displayName: "Two Updated" },
    2_000,
  );

  const keyOne = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:one");
  const keyTwo = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:two");

  const delta = await readProfilesByKeys(
    db,
    [keyOne, keyTwo, "not-a-key", "ABCDEF".padEnd(32, "0"), ""],
    {
      knownVersions: new Map([
        [keyOne, 1],
        [keyTwo, 1],
      ]),
    },
  );
  assert.equal(delta.size, 1);
  assert.equal(delta.has(keyOne), false);
  assert.equal(delta.get(keyTwo)?.displayName, "Two Updated");
  assert.equal(delta.get(keyTwo)?.version, 2);

  // Missing DB or empty inputs return empty Map cleanly.
  assert.equal((await readProfiles(undefined, [])).size, 0);
  assert.equal((await readProfilesByKeys(db, ["bad"])).size, 0);
});

test("reads use D1 read replicas via first-unconstrained and fall back to primary on replica failure", async (t) => {
  const db = replicatedD1(t);
  await upsertProfile(
    db,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "Ada",
      imageUrl: "https://avatars.example/ada.png",
    },
    1_000,
  );
  db.replicate();
  db.served.length = 0;

  const key = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:ada");
  const fromReplica = await readProfilesByKeys(db, [key]);
  assert.equal(fromReplica.get(key)?.displayName, "Ada");
  assert.deepEqual(db.served, ["replica"]);

  // Replica outage falls back to primary transparently.
  db.replicaMode = "fail";
  db.served.length = 0;
  const fromFallback = await readProfilesByKeys(db, [key]);
  assert.equal(fromFallback.get(key)?.displayName, "Ada");
  assert.deepEqual(db.served, ["replica", "primary"]);
});
