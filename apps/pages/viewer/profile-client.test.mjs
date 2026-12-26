import assert from "node:assert/strict";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { ProfileClient } from "./profile-client.ts";
import { attribution } from "./comment-thread-display.ts";

const KEY_ADA = "a".repeat(32);
const KEY_BOT = "b".repeat(32);

test("ProfileClient enforces monotonic version merge and supports null clearing", async () => {
  const client = new ProfileClient({ indexedDB: null });
  let notifications = 0;
  const unsub = client.subscribe(() => {
    notifications += 1;
  });

  await client.merge(
    { "user:user:kilo:ada": KEY_ADA },
    {
      [KEY_ADA]: {
        displayName: "Ada v2",
        imageUrl: "https://avatars.example/ada-2.png",
        version: 2,
      },
    },
  );
  assert.equal(notifications, 1);
  assert.deepEqual(client.resolveProfile("user:kilo:ada"), {
    displayName: "Ada v2",
    imageUrl: "https://avatars.example/ada-2.png",
    version: 2,
  });

  // Older and equal versions are ignored (monotonic merge).
  const staleChanged = await client.merge(null, {
    [KEY_ADA]: {
      displayName: "Ada v1",
      imageUrl: "https://avatars.example/ada-1.png",
      version: 1,
    },
  });
  assert.equal(staleChanged, false);
  const equalChanged = await client.merge(null, {
    [KEY_ADA]: {
      displayName: "Ada v2-other",
      imageUrl: "https://avatars.example/ada-other.png",
      version: 2,
    },
  });
  assert.equal(equalChanged, false);
  assert.equal(notifications, 1);
  assert.equal(client.resolveProfile("user:kilo:ada")?.displayName, "Ada v2");

  // Newer version can explicitly clear displayName and imageUrl to null.
  const clearedChanged = await client.merge(null, {
    [KEY_ADA]: {
      displayName: null,
      imageUrl: null,
      version: 3,
    },
  });
  assert.equal(clearedChanged, true);
  assert.equal(notifications, 2);
  assert.deepEqual(client.resolveProfile("user:kilo:ada"), {
    displayName: null,
    imageUrl: null,
    version: 3,
  });

  unsub();
});

test("resolveProfile prefers verified agent profile over user profile and falls back to user", async () => {
  const client = new ProfileClient({ indexedDB: null });
  await client.merge(
    {
      "user:user:kilo:ada": KEY_ADA,
      "agent:agent:kilo:bot-1": KEY_BOT,
    },
    {
      [KEY_ADA]: {
        displayName: "Ada Lovelace",
        imageUrl: "https://avatars.example/ada.png",
        version: 1,
      },
    },
  );

  // Agent profile not cached yet -> falls back to user profile when principal is supplied.
  assert.equal(
    client.resolveProfile("user:kilo:ada", "agent:kilo:bot-1")?.displayName,
    "Ada Lovelace",
  );
  // Agent-only lookup returns null when agent profile is absent.
  assert.equal(client.resolveProfile(null, "agent:kilo:bot-1"), null);

  // Once agent profile arrives, agent takes precedence over user.
  await client.merge(null, {
    [KEY_BOT]: {
      displayName: "Review Bot",
      imageUrl: "https://avatars.example/bot.png",
      version: 1,
    },
  });
  assert.equal(
    client.resolveProfile("user:kilo:ada", "agent:kilo:bot-1")?.displayName,
    "Review Bot",
  );
  assert.equal(client.resolveProfile("user:kilo:ada")?.displayName, "Ada Lovelace");
  assert.equal(client.resolveProfile("user:kilo:unknown"), null);
});

test("ProfileClient works in-memory when indexedDB is absent or blocked", async () => {
  const blockedIdb = {
    open() {
      throw new Error("IndexedDB blocked");
    },
  };
  const client = new ProfileClient({ indexedDB: blockedIdb });
  await client.hydrate();
  await client.merge(
    { "user:user:kilo:ada": KEY_ADA },
    { [KEY_ADA]: { displayName: "Ada", imageUrl: null, version: 1 } },
  );
  assert.equal(client.resolveProfile("user:kilo:ada")?.displayName, "Ada");
});

test("ProfileClient persists updated profiles to IndexedDB and hydrates into a fresh instance", async () => {
  const idb = new IDBFactory();
  const dbName = `pages-profiles-test-${crypto.randomUUID()}`;
  const writer = new ProfileClient({ dbName, indexedDB: idb });
  await writer.merge(
    { "user:user:kilo:ada": KEY_ADA },
    {
      [KEY_ADA]: {
        displayName: "Ada Persisted",
        imageUrl: "https://avatars.example/ada.png",
        version: 4,
      },
    },
  );
  await writer.close();

  const reader = new ProfileClient({ dbName, indexedDB: idb });
  await reader.hydrate();
  assert.deepEqual(reader.knownVersions(), { [KEY_ADA]: 4 });
  await reader.merge({ "user:user:kilo:ada": KEY_ADA }, null);
  assert.deepEqual(reader.resolveProfile("user:kilo:ada"), {
    displayName: "Ada Persisted",
    imageUrl: "https://avatars.example/ada.png",
    version: 4,
  });
  await reader.close();
});

test("fetchPageProfiles sends incremental known versions and merges updates", async () => {
  const client = new ProfileClient({ indexedDB: null });
  const calls = [];
  let callIndex = 0;

  const fetchFn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    callIndex += 1;
    if (callIndex === 1) {
      return Response.json({
        subjects: { "user:user:kilo:ada": KEY_ADA },
        profiles: {
          [KEY_ADA]: {
            displayName: "Ada v1",
            imageUrl: "https://avatars.example/ada-1.png",
            version: 1,
          },
        },
      });
    }
    return Response.json({
      subjects: { "user:user:kilo:ada": KEY_ADA },
      profiles: {
        [KEY_ADA]: {
          displayName: "Ada v2",
          imageUrl: "https://avatars.example/ada-2.png",
          version: 2,
        },
      },
    });
  };

  const ok1 = await client.fetchPageProfiles("pg_123", { fetchFn });
  assert.equal(ok1, true);
  assert.equal(calls[0].url, "/api/pages/pg_123/profiles");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.deepEqual(calls[0].body, { known: {} });
  assert.equal(client.resolveProfile("user:kilo:ada")?.displayName, "Ada v1");

  const ok2 = await client.fetchPageProfiles("pg_123", { fetchFn });
  assert.equal(ok2, true);
  assert.deepEqual(calls[1].body, { known: { [KEY_ADA]: 1 } });
  assert.equal(client.resolveProfile("user:kilo:ada")?.displayName, "Ada v2");

  // Non-OK response returns false and keeps existing cache intact.
  const ok3 = await client.fetchPageProfiles("pg_123", {
    fetchFn: async () => new Response("forbidden", { status: 403 }),
  });
  assert.equal(ok3, false);
  assert.equal(client.resolveProfile("user:kilo:ada")?.displayName, "Ada v2");
});

test("attribution uses live profile displayName with legacy fallback", async () => {
  const client = new ProfileClient({ indexedDB: null });
  await client.merge(
    {
      "user:user:kilo:ada": KEY_ADA,
      "agent:agent:kilo:bot-1": KEY_BOT,
    },
    {
      [KEY_ADA]: { displayName: "Ada Live", imageUrl: null, version: 2 },
      [KEY_BOT]: { displayName: "Kilo Reviewer", imageUrl: null, version: 1 },
    },
  );
  const resolve = (principal, actorId) => client.resolveProfile(principal, actorId);

  const human = attribution(
    { principal: "user:kilo:ada", displayName: "Ada Frozen", driver: "Browser" },
    resolve,
  );
  assert.equal(human.name, "Ada Live");
  assert.equal(human.person, "Ada Live");

  const agent = attribution(
    {
      principal: "user:kilo:ada",
      displayName: "Ada Frozen",
      driver: "Kilo",
      actor: { id: "agent:kilo:bot-1" },
    },
    resolve,
  );
  assert.equal(agent.name, "Kilo Reviewer");
  assert.equal(agent.person, "Ada Live");
  assert.equal(agent.onBehalfOf, "Ada");

  // Fallback to frozen document displayName when no live profile exists.
  const legacy = attribution(
    { principal: "user:kilo:other", displayName: "Frozen Name", driver: "Browser" },
    resolve,
  );
  assert.equal(legacy.name, "Frozen Name");
});

test("ProfileClient.clear cancels in-flight fetchPageProfiles and wipes memory and IndexedDB", async () => {
  const idb = new IDBFactory();
  const dbName = `pages-profiles-clear-${crypto.randomUUID()}`;
  const client = new ProfileClient({ dbName, indexedDB: idb });

  await client.merge(
    { "user:user:kilo:ada": KEY_ADA },
    {
      [KEY_ADA]: {
        displayName: "Ada Cached",
        imageUrl: "https://avatars.example/ada.png",
        version: 2,
      },
    },
    "pg_1",
  );
  assert.equal(client.resolveProfile("user:kilo:ada")?.displayName, "Ada Cached");

  let resolveFetch;
  const fetchPromise = client.fetchPageProfiles("pg_1", {
    fetchFn: () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
  });

  // Let hydrate finish so fetchFn is invoked and waiting in-flight.
  await new Promise((resolve) => setTimeout(resolve, 10));

  let notifications = 0;
  const unsub = client.subscribe(() => {
    notifications += 1;
  });

  await client.clear();
  assert.equal(notifications, 1);
  assert.equal(client.resolveProfile("user:kilo:ada"), null);
  assert.deepEqual(client.knownVersions("pg_1"), {});

  // Resolving the pre-clear fetch must be discarded without re-populating memory or IDB.
  resolveFetch(
    Response.json({
      subjects: { "user:user:kilo:ada": KEY_ADA },
      profiles: {
        [KEY_ADA]: {
          displayName: "Ada Stale After Clear",
          imageUrl: "https://avatars.example/ada-stale.png",
          version: 3,
        },
      },
    }),
  );
  assert.equal(await fetchPromise, false);
  assert.equal(client.resolveProfile("user:kilo:ada"), null);
  assert.equal(notifications, 1);

  unsub();
  await client.close();

  // A fresh client opening the same IndexedDB sees an empty store.
  const fresh = new ProfileClient({ dbName, indexedDB: idb });
  await fresh.hydrate();
  assert.deepEqual(fresh.knownVersions(), {});
  await fresh.close();
});

test("ProfileClient rejects non-HTTPS, credentialed, and oversized imageUrl on merge and IDB hydration", async () => {
  const idb = new IDBFactory();
  const dbName = `pages-profiles-url-${crypto.randomUUID()}`;
  const client = new ProfileClient({ dbName, indexedDB: idb });

  const invalidUrls = [
    "javascript:alert(1)",
    "data:image/svg+xml,<svg/>",
    "http://avatars.example/insecure.png",
    "https://user:pass@avatars.example/cred.png",
    `https://avatars.example/${"a".repeat(2050)}.png`,
    "not-a-url",
  ];

  for (let i = 0; i < invalidUrls.length; i += 1) {
    const key = (i + 1).toString(16).padStart(32, "0");
    await client.merge(
      { [`user:user:kilo:u${i}`]: key },
      { [key]: { displayName: `User ${i}`, imageUrl: invalidUrls[i], version: 1 } },
    );
    assert.equal(
      client.resolveProfile(`user:kilo:u${i}`)?.imageUrl,
      null,
      `expected null for invalid URL: ${invalidUrls[i]}`,
    );
  }

  // Tamper directly with IndexedDB to inject unsafe URLs and verify hydrate() sanitizes them.
  const db = await new Promise((resolve, reject) => {
    const req = idb.open(dbName, 1);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise((resolve, reject) => {
    const tx = db.transaction("profiles", "readwrite");
    const store = tx.objectStore("profiles");
    store.put({
      subjectKey: KEY_ADA,
      displayName: "Tampered Ada",
      imageUrl: "javascript:alert(1)",
      version: 5,
    });
    store.put({
      subjectKey: KEY_BOT,
      displayName: "Valid Bot",
      imageUrl: "https://avatars.example/bot.png",
      version: 5,
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  await client.close();

  const reader = new ProfileClient({ dbName, indexedDB: idb });
  await reader.hydrate();
  await reader.merge(
    {
      "user:user:kilo:ada": KEY_ADA,
      "agent:agent:kilo:bot": KEY_BOT,
    },
    null,
  );
  assert.deepEqual(reader.resolveProfile("user:kilo:ada"), {
    displayName: "Tampered Ada",
    imageUrl: null,
    version: 5,
  });
  assert.deepEqual(reader.resolveProfile(null, "agent:kilo:bot"), {
    displayName: "Valid Bot",
    imageUrl: "https://avatars.example/bot.png",
    version: 5,
  });
  await reader.close();
});

test("ProfileClient preserves newer IndexedDB versions across tabs (monotonic IDB persistence)", async () => {
  const idb = new IDBFactory();
  const dbName = `pages-profiles-crosstab-${crypto.randomUUID()}`;

  const tabNew = new ProfileClient({ dbName, indexedDB: idb });
  await tabNew.merge(
    { "user:user:kilo:ada": KEY_ADA },
    {
      [KEY_ADA]: {
        displayName: "Ada v5",
        imageUrl: "https://avatars.example/ada-5.png",
        version: 5,
      },
    },
  );
  await tabNew.close();

  // Second tab has never hydrated v5 and writes v2; IDB must keep v5.
  const tabOld = new ProfileClient({ dbName, indexedDB: idb });
  await tabOld.merge(
    { "user:user:kilo:ada": KEY_ADA },
    {
      [KEY_ADA]: {
        displayName: "Ada v2",
        imageUrl: "https://avatars.example/ada-2.png",
        version: 2,
      },
    },
  );
  await tabOld.close();

  const reader = new ProfileClient({ dbName, indexedDB: idb });
  await reader.hydrate();
  await reader.merge({ "user:user:kilo:ada": KEY_ADA }, null);
  assert.deepEqual(reader.resolveProfile("user:kilo:ada"), {
    displayName: "Ada v5",
    imageUrl: "https://avatars.example/ada-5.png",
    version: 5,
  });
  await reader.close();
});

test("ProfileClient prioritizes current pageId keys in knownVersions when over 200 profiles are cached", async () => {
  const client = new ProfileClient({ indexedDB: null });
  const bulkProfiles = {};
  const bulkSubjects = {};
  for (let i = 0; i < 210; i += 1) {
    const key = (i + 1).toString(16).padStart(32, "0");
    bulkSubjects[`user:user:kilo:bulk-${i}`] = key;
    bulkProfiles[key] = { displayName: `Bulk ${i}`, imageUrl: null, version: 1 };
  }
  await client.merge(bulkSubjects, bulkProfiles, "pg_other");
  await client.merge(
    { "user:user:kilo:ada": KEY_ADA },
    { [KEY_ADA]: { displayName: "Ada", imageUrl: null, version: 7 } },
    "pg_current",
  );

  const known = client.knownVersions("pg_current");
  assert.equal(Object.keys(known).length, 200);
  assert.equal(known[KEY_ADA], 7);
});

test("ProfileClient bounds stalled hydrate with timeout and notifies before slow IDB writes", async () => {
  const stalledIdb = {
    open() {
      // Never settles onsuccess/onerror/onblocked.
      return {};
    },
  };
  const client = new ProfileClient({ indexedDB: stalledIdb, hydrateTimeoutMs: 25 });
  let notifiedBeforeMergeSettled = false;
  let mergeSettled = false;
  const unsub = client.subscribe(() => {
    if (!mergeSettled) notifiedBeforeMergeSettled = true;
  });

  const start = Date.now();
  const ok = await client.fetchPageProfiles("pg_stalled", {
    fetchFn: async () =>
      Response.json({
        subjects: { "user:user:kilo:ada": KEY_ADA },
        profiles: { [KEY_ADA]: { displayName: "Ada Fast", imageUrl: null, version: 1 } },
      }),
  });
  mergeSettled = true;
  unsub();
  const elapsed = Date.now() - start;
  assert.equal(ok, true);
  assert.equal(notifiedBeforeMergeSettled, true);
  assert.ok(elapsed < 400, `expected bounded hydrate, took ${elapsed}ms`);
  assert.equal(client.resolveProfile("user:kilo:ada")?.displayName, "Ada Fast");
});
