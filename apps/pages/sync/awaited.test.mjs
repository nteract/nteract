// A connection that asks for a document the host doesn't have is told so and
// remembered (host.ts `awaited`), and gets the document when the host comes to
// serve it, if it may read it then. `SyncClient.find` with `onMissing` waits
// for that.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { AWAITS_ANY, HOST_LIMITS, defaultPolicy } from "./host.ts";
import { browser, host, idle, newId, raw, reconnect, until, urlOf } from "./test-helpers.mjs";

const reader = (principal = "account:reader") => ({ principal, role: "viewer" });
const doc = () => A.from({ title: "Made later" });
const ask = (client, id, r = 1) => client.link.client.send({ t: "sync", doc: id, m: null, r });
const about = (client, id) => client.frames.filter((frame) => frame.doc === id);

test("a document created after the host answered none is sent to the connection that asked", async () => {
  const h = await host();
  const id = newId();
  const asked = raw(h, reader());
  const silent = raw(h, reader("account:silent"));
  ask(asked, id);
  await until(() => about(asked, id).length === 1);
  assert.equal(about(asked, id)[0].has, false);
  await h.seed(id, "page", doc());
  await until(() => about(asked, id).length === 2, { label: "the document" });
  const sent = about(asked, id)[1];
  assert.equal(sent.has, true);
  assert.equal(sent.r, undefined, "it answers no frame");
  assert.equal(asked.conn.awaited.size, 0);
  await idle();
  assert.equal(silent.frames.length, 0, "a connection that didn't ask hears nothing");
});

test("a missing document and one the connection can't read get the same answer, then and later", async () => {
  const h = await host({
    policy: {
      canRead: (conn, document) => defaultPolicy.canRead(conn) && document.kind !== "secret",
    },
  });
  const [secret, missing, later] = [newId(), newId(), newId()];
  await h.seed(secret, "secret", doc());
  const client = raw(h, reader());
  for (const id of [secret, missing, later]) ask(client, id);
  await until(() => client.frames.length === 3);
  const answers = client.frames.map(({ doc: _doc, ...rest }) => rest);
  assert.deepEqual(answers[0], answers[1]);
  // Neither a write to the one it can't read nor the creation of another
  // like it says anything.
  await h.seed(later, "secret", doc());
  h.hostActorPrefix = "ab";
  await h.mutate(secret, (draft) => (draft.title = "Changed"));
  await idle();
  assert.equal(client.frames.length, 3);
});

test("access is checked when the document is created, not only when it was asked for", async () => {
  let now = 0;
  const h = await host({ now: () => now });
  const id = newId();
  const lapsed = raw(h, { ...reader(), expiresAt: 100 });
  const gone = raw(h, reader("account:gone"));
  ask(lapsed, id);
  ask(gone, id);
  await until(() => lapsed.frames.length === 1 && gone.frames.length === 1);
  gone.link.client.close();
  await until(() => gone.conn.closed);
  now = 200;
  await h.seed(id, "page", doc());
  await until(() => lapsed.conn.closed, { label: "the lapsed connection closes" });
  assert.deepEqual(
    lapsed.frames.slice(1).map((frame) => [frame.t, frame.code]),
    [["refused", "expired"]],
  );
  assert.equal(gone.frames.length, 1);
});

test("a connection that asks for more than the bound waits for any document it may read", async () => {
  const waits = [];
  const h = await host({
    policy: {
      canRead: (conn, document) => defaultPolicy.canRead(conn) && document.kind !== "secret",
      awaited: (_conn, id) => waits.push(id),
    },
  });
  const client = raw(h, reader());
  const ids = Array.from({ length: HOST_LIMITS.maxAwaited + 6 }, newId);
  for (const id of [...ids, ids[0]]) ask(client, id);
  await until(() => client.frames.length === ids.length + 1);
  assert.ok(client.frames.every((frame) => frame.has === false));
  const kept = ids.slice(0, HOST_LIMITS.maxAwaited);
  assert.deepEqual(waits, [...kept, AWAITS_ANY], "each is reported once, then the marker");
  assert.deepEqual([...client.conn.awaited], [AWAITS_ANY], "the set stays bounded");
  // The first and the last it asked for both arrive, however many it named.
  for (const id of [ids[0], ids.at(-1)]) {
    await h.seed(id, "page", doc());
    await until(() => about(client, id).some((frame) => frame.has), { label: "the document" });
  }
  const secret = newId();
  await h.seed(secret, "secret", doc());
  await idle();
  assert.equal(about(client, secret).length, 0, "one it can't read stays unsaid");

  // What was reported restores the waits after an eviction.
  const woken = raw(h, reader("account:woken"));
  h.rejoin(woken.conn, waits);
  const late = newId();
  await h.seed(late, "page", doc());
  await until(() => about(woken, late).some((frame) => frame.has));
});

test("only a sync frame asks for a document", async () => {
  const h = await host();
  const other = raw(h, reader("account:other"));
  const e = { messageId: "m", origin: { kind: "browser", id: "x" }, payload: new Uint8Array([1]) };
  other.link.client.send({ t: "eph", doc: newId(), e });
  await until(() => other.frames.length === 1);
  assert.equal(other.conn.awaited.size, 0);
});

test("a rehydrated connection waits again for the documents this host doesn't serve", async () => {
  const h = await host();
  const [served, awaited] = [newId(), newId()];
  await h.seed(served, "page", doc());
  const client = raw(h, reader());
  h.rejoin(client.conn, [served, awaited]);
  assert.deepEqual([...client.conn.awaited], [awaited]);
  await h.seed(awaited, "page", doc());
  await until(() => about(client, awaited).some((frame) => frame.has));
});

test("find waits past a missing document only when asked to, and ends with its signal", async () => {
  const h = await host();
  const [later, never] = [newId(), newId()];
  const client = await browser(h, reader());
  try {
    await assert.rejects(client.repo.find(urlOf(never)), /is unavailable$/);
    let told = 0;
    const found = client.repo.find(urlOf(later), { onMissing: () => told++ });
    await until(() => told === 1);
    const stop = new AbortController();
    const stopped = client.repo.find(urlOf(never), {
      signal: stop.signal,
      onMissing: () => stop.abort(Error("enough")),
    });
    await assert.rejects(stopped, /enough/);
    await h.seed(later, "page", doc());
    assert.equal((await found).doc().title, "Made later");
    assert.equal(told, 1);
  } finally {
    await client.repo.shutdown();
  }
});

test("a waiting find asks again on the next connection, where the document may already be", async () => {
  const h = await host();
  const [between, after] = [newId(), newId()];
  const client = await browser(h, reader());
  try {
    let told = 0;
    const finds = [between, after].map((id) =>
      client.repo.find(urlOf(id), { onMissing: () => told++ }),
    );
    await until(() => told === 2);
    client.link.host.close();
    await until(() => !client.repo.connected);
    await h.seed(between, "page", doc());
    reconnect(client, h);
    assert.equal((await finds[0]).doc().title, "Made later");
    await h.seed(after, "page", doc());
    assert.equal((await finds[1]).doc().title, "Made later");
  } finally {
    await client.repo.shutdown();
  }
});

test("a waiting find gets a document the host already served empty", async () => {
  const h = await host();
  const id = newId();
  // Registered, as a create whose first import failed leaves it.
  h.register(id, "page");
  const client = await browser(h, reader());
  try {
    let told = 0;
    const found = client.repo.find(urlOf(id), { onMissing: () => told++ });
    await until(() => told === 1);
    await h.seed(id, "page", doc());
    assert.equal((await found).doc().title, "Made later");
  } finally {
    await client.repo.shutdown();
  }
});

test("a wait that was given up isn't asked for on the next connection", async () => {
  const h = await host();
  const [dropped, wanted] = [newId(), newId()];
  const client = await browser(h, reader());
  try {
    const stop = new AbortController();
    await assert.rejects(
      client.repo.find(urlOf(dropped), {
        signal: stop.signal,
        onMissing: () => stop.abort(Error("enough")),
      }),
      /enough/,
    );
    let told = 0;
    const found = client.repo.find(urlOf(wanted), { onMissing: () => told++ });
    await until(() => told === 1);
    reconnect(client, h);
    await until(() => client.conn.awaited.has(wanted));
    await idle();
    assert.deepEqual([...client.conn.awaited], [wanted]);
    await h.seed(wanted, "page", doc());
    await found;
  } finally {
    await client.repo.shutdown();
  }
});
