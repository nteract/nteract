import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { eventBounds, EventsHost } from "./mcp-events.ts";
import { encodeCursor } from "./mcp-event-types.ts";
import { eventsExist, MCP_EVENT_MIGRATIONS, PENDING_MAX } from "./mcp-event-store.ts";
import { migrateObjectSchema } from "./object-sql-schema.ts";
import {
  COMMENT_INBOX_MIGRATIONS,
  applyInboxPush,
  applyInboxRemoval,
  migrateCommentInbox,
} from "./user-comment-inbox.ts";
import { WEBHOOK_ATTEMPTS, WEBHOOK_RETRY_DELAYS_MS } from "./webhook-delivery-machine.ts";

const ME = "user:fixture:me";
const OTHER = "user:fixture:other";
const PAGE = "00000001-0000-4000-8000-000000000000";
const SECOND = "00000002-0000-4000-8000-000000000000";
const SHARED = "00000003-0000-4000-8000-000000000000";
const URL_A = "https://receiver.example.com/hooks/a";
const secretOf = (byte) => `whsec_${Buffer.alloc(32, byte).toString("base64")}`;
const SECRET = secretOf(7);
const env = { PAGES_OAUTH_METADATA_EGRESS: "public-https" };
const person = { principal: OTHER, displayName: "Robin", driver: "Browser" };
const agent = {
  principal: ME,
  displayName: "Me",
  driver: "Claude Code",
  agent: { name: "Claude" },
};

/** An account's events over real SQLite, a clock the test moves, and an
 * endpoint that answers `endpoint.reply`. */
function world(t, { config = env } = {}) {
  const storage = sqliteObject(t);
  migrateCommentInbox(storage);
  const clock = { now: Date.parse("2026-12-24T12:00:00Z") };
  const alarm = { at: null };
  const errors = [];
  const sent = [];
  const endpoint = {
    reply: ({ body }) =>
      body.type === "verification"
        ? { status: 200, text: JSON.stringify({ challenge: body.challenge }) }
        : { status: 200 },
  };
  const grants = { active: async () => true };
  const owned = new Set([PAGE, SECOND]);
  const projects = new Map();
  const access = new Map([[SHARED, "ok"]]);
  const make = () =>
    new EventsHost({
      storage,
      env: config,
      origin: () => "https://pages.example",
      arm: async (at) => void (alarm.at = at),
      grantActive: (id) => grants.active(id),
      projectPages: async (id) => {
        const pages = projects.get(id);
        return pages ? { pages, current: () => projects.get(id) === pages } : null;
      },
      now: () => clock.now,
      onError: (error) => errors.push(error),
      send: async (url, message, options) => {
        const call = { url, ...message, body: JSON.parse(message.body), raw: message.body };
        sent.push(call);
        return await endpoint.reply(call, options);
      },
    });
  const w = {
    host: make(),
    storage,
    clock,
    alarm,
    errors,
    sent,
    endpoint,
    grants,
    owned,
    projects,
    access,
  };
  w.restart = () => (w.host = make());
  w.caller = (extra = {}) => ({
    principal: ME,
    grantId: "grant-1",
    beta: false,
    owns: async (pageId) => owned.has(pageId),
    confirm: async (pageId) => access.get(pageId) ?? "denied",
    ...extra,
  });
  let revision = 0;
  w.comment = async (pageId, threadId, messageId, author = person, extra = {}) => {
    const source = pageId === SHARED ? "shared" : "owned";
    applyInboxPush(
      storage,
      {
        page_id: pageId,
        title: "Launch plan",
        acl_revision: 1,
        lifecycle_revision: 1,
        revision: ++revision,
        truncated: false,
        threads: [
          {
            thread_id: threadId,
            status: "open",
            quote: "the 14th",
            opening: "Opening",
            message_count: 1,
            participating: true,
            actors: [author],
            last: {
              message_id: messageId,
              created_at: new Date(clock.now).toISOString(),
              author,
              preview: `Text of ${messageId}`,
            },
            ...extra,
          },
        ],
      },
      { source },
    );
    await w.host.publish("comment.created");
  };
  w.subscribe = (params = {}, caller) =>
    w.host.subscribe(w.caller(caller), {
      name: "comment.created",
      arguments: {},
      delivery: { mode: "webhook", url: URL_A, secret: SECRET },
      ...params,
    });
  /** Let the alarm run whenever it is due, up to `ms` from now. */
  w.run = async (ms = 0) => {
    const end = clock.now + ms;
    for (let i = 0; i < 1000 && alarm.at !== null && alarm.at <= end; i++) {
      clock.now = Math.max(clock.now, alarm.at);
      alarm.at = null;
      await w.host.deliver();
    }
    clock.now = end;
  };
  w.events = () => sent.filter(({ body }) => body.eventId);
  return w;
}
const refuses = (promise, kind, data) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.kind, kind, error.stack);
    if (data) assert.deepEqual(error.data, data);
    return true;
  });
const verifies = ({ headers, raw }, secret) =>
  headers["webhook-signature"].split(" ").includes(
    `v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
      .update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${raw}`)
      .digest("base64")}`,
  );

test("an account that never uses events gets no table", async (t) => {
  const w = world(t);
  await w.comment(PAGE, "t1", "m1");
  await w.host.pageUpdated({ pageId: PAGE, title: "A", updatedAt: "2026-12-24T12:00:00.000Z" });
  await w.host.deliver();
  w.host.pageGone(PAGE, { deleted: true });
  assert.equal(eventsExist(w.storage), false);
  assert.deepEqual(w.errors, []);
});

test("a cold delivery alarm upgrades the original queue without losing its lease or cursor", async (t) => {
  const w = world(t);
  migrateObjectSchema(w.storage, {
    table: "mcp_event_schema",
    migrations: MCP_EVENT_MIGRATIONS.slice(0, 1),
  });
  w.storage.sql.exec(
    `INSERT INTO mcp_event_subscriptions
    (id,name,arguments,url,secret,beta,created_at,expires_at,position,skipped)
    VALUES ('sub_old','comment.created','{}',?,?,0,?,?,1,1)`,
    URL_A,
    SECRET,
    w.clock.now,
    w.clock.now + 60_000,
  );
  const event = {
    position: 1,
    key: "first",
    page_id: PAGE,
    timestamp: new Date(w.clock.now).toISOString(),
    data: { message_id: "m1" },
  };
  w.storage.sql.exec(
    `INSERT INTO mcp_event_deliveries
    (message_id,subscription_id,position,page_id,event,state,attempt,due_at)
    VALUES ('msg_old','sub_old',1,?,?,'waiting',0,?)`,
    PAGE,
    JSON.stringify(event),
    w.clock.now,
  );
  w.restart();
  await w.host.deliver();
  assert.deepEqual(
    w.events().map(({ body }) => [body.data.message_id, body.cursor]),
    [["m1", "e1-1"]],
  );
  assert.deepEqual(
    w.storage.rows("SELECT skipped, ended, publish_at FROM mcp_event_subscriptions"),
    [{ skipped: 1, ended: 0, publish_at: null }],
  );
  assert.deepEqual(w.errors, []);
});

test("poll starts from now, then returns each comment once", async (t) => {
  const w = world(t);
  await w.comment(PAGE, "t0", "before");
  const start = await w.host.poll(w.caller(), { name: "comment.created", cursor: null });
  assert.deepEqual(start.events, []);
  await w.comment(SECOND, "t1", "m1");
  const next = await w.host.poll(w.caller(), { name: "comment.created", cursor: start.cursor });
  assert.equal(next.events.length, 1);
  const [event] = next.events;
  assert.match(event.eventId, /^evt_[0-9a-f]{32}$/);
  assert.deepEqual(event.data, {
    page_id: SECOND,
    page_title: "Launch plan",
    thread_id: "t1",
    message_id: "m1",
    url: `https://pages.example/p/${SECOND}/Launch-plan?thread=t1`,
    status: "open",
    message_count: 1,
    author_kind: "person",
    author_name: "Robin",
    quote: "the 14th",
    text: "Text of m1",
  });
  assert.equal("cursor" in event, false);
  const again = await w.host.poll(w.caller(), { name: "comment.created", cursor: start.cursor });
  assert.equal(again.events[0].eventId, event.eventId, "a repeated poll names the same event");
  const empty = await w.host.poll(w.caller(), { name: "comment.created", cursor: next.cursor });
  assert.deepEqual([empty.events, empty.cursor], [[], next.cursor]);
});

test("an agent's reply is not an event unless asked for", async (t) => {
  const w = world(t);
  const { cursor } = await w.host.poll(w.caller(), { name: "comment.created" });
  await w.comment(PAGE, "t1", "m1", agent);
  const poll = (args) =>
    w.host.poll(w.caller(), { name: "comment.created", cursor, arguments: args });
  assert.deepEqual((await poll({})).events, []);
  const [event] = (await poll({ from: "anyone" })).events;
  assert.deepEqual([event.data.author_kind, event.data.author_name], ["agent", "Claude"]);
});

test("poll pages a backlog in order and says when age cut it", async (t) => {
  const w = world(t);
  const { cursor } = await w.host.poll(w.caller(), { name: "comment.created" });
  await w.comment(PAGE, "t1", "m1");
  w.clock.now += 60_000;
  await w.comment(SECOND, "t2", "m2");
  const first = await w.host.poll(w.caller(), { name: "comment.created", cursor, maxEvents: 1 });
  assert.deepEqual([first.events[0].data.message_id, first.hasMore], ["m1", true]);
  const second = await w.host.poll(w.caller(), { name: "comment.created", cursor: first.cursor });
  assert.deepEqual([second.events[0].data.message_id, second.hasMore], ["m2", false]);
  const recent = await w.host.poll(w.caller(), {
    name: "comment.created",
    cursor,
    maxAgeMs: 30_000,
  });
  assert.deepEqual(
    [recent.events.map((event) => event.data.message_id), recent.truncated],
    [["m2"], true],
  );
  const ahead = await w.host.poll(w.caller(), { name: "comment.created", cursor: "e1-999" });
  assert.equal(ahead.truncated, true, "a position never reached resets");
  await refuses(
    w.host.poll(w.caller(), { name: "comment.created", cursor: "7" }),
    "invalid_params",
  );
});

test("poll shows a shared Page only once its host confirms, and never skips an unanswered one", async (t) => {
  const w = world(t);
  const { cursor } = await w.host.poll(w.caller(), { name: "comment.created" });
  await w.comment(PAGE, "t1", "m1");
  await w.comment(SHARED, "t2", "m2");
  const poll = (from) => w.host.poll(w.caller(), { name: "comment.created", cursor: from });
  w.access.set(SHARED, "unavailable");
  const held = await poll(cursor);
  assert.deepEqual(
    held.events.map((event) => event.data.message_id),
    ["m1"],
  );
  w.access.set(SHARED, "ok");
  const later = await poll(held.cursor);
  assert.equal(later.events[0].data.text, "Text of m2");
  w.access.set(SHARED, "denied");
  const denied = await poll(held.cursor);
  assert.deepEqual([denied.events, denied.cursor], [[], later.cursor]);
});

test("a subscriber gets a signed event for each new comment", async (t) => {
  const w = world(t);
  await w.comment(PAGE, "t0", "before");
  const subscribed = await w.subscribe();
  assert.match(subscribed.id, /^sub_[0-9a-f]{64}$/);
  assert.equal(Date.parse(subscribed.refreshBefore) - w.clock.now, eventBounds.grantLeaseMs);
  assert.equal(subscribed.truncated, false);
  assert.equal("deliveryStatus" in subscribed, false);
  const [challenge] = w.sent;
  assert.equal(challenge.body.type, "verification");
  assert.match(challenge.headers["webhook-id"], /^msg_verification_/);
  assert.equal(challenge.headers["X-MCP-Subscription-Id"], subscribed.id);
  assert.ok(verifies(challenge, SECRET));

  await w.comment(PAGE, "t1", "m1");
  assert.equal(w.events().length, 0, "only the alarm sends");
  await w.run();
  const [event] = w.events();
  assert.ok(verifies(event, SECRET));
  assert.equal(event.body.name, "comment.created");
  assert.equal(event.body.data.text, "Text of m1");
  assert.equal(event.headers["webhook-id"], event.body.eventId, "the draft names both the same");
  await w.run(WEBHOOK_RETRY_DELAYS_MS.at(-1));
  assert.equal(w.events().length, 1);
});

test("a beta subscriber gets a random message id and its delivery status", async (t) => {
  const w = world(t);
  await w.subscribe({}, { beta: true });
  await w.comment(PAGE, "t1", "m1");
  await w.run();
  const [event] = w.events();
  assert.match(event.headers["webhook-id"], /^msg_[0-9a-f]{32}$/);
  assert.notEqual(event.headers["webhook-id"], event.body.eventId);
  const refreshed = await w.subscribe({ cursor: event.body.cursor }, { beta: true });
  assert.deepEqual(refreshed.deliveryStatus, {
    active: true,
    lastDeliveryAt: new Date(w.clock.now).toISOString(),
    lastError: null,
  });
  assert.equal(refreshed.cursor, event.body.cursor);
});

test("a webhook for someone else's Page carries links and no text", async (t) => {
  const w = world(t);
  await w.subscribe();
  await w.comment(SHARED, "t1", "m1");
  await w.run();
  assert.deepEqual(w.events()[0].body.data, {
    page_id: SHARED,
    thread_id: "t1",
    message_id: "m1",
    url: `https://pages.example/p/${SHARED}?thread=t1`,
    status: "open",
    message_count: 1,
    author_kind: "person",
  });
});

test("filters apply before delivery", async (t) => {
  const w = world(t);
  await w.subscribe({ arguments: { page_id: SECOND } });
  await w.comment(PAGE, "t1", "m1");
  await w.comment(SECOND, "t2", "m2");
  await w.run();
  assert.deepEqual(
    w.events().map(({ body }) => body.data.message_id),
    ["m2"],
  );
});

test("subscribing is refused without access, a safe callback, or a mode on offer", async (t) => {
  const w = world(t);
  const at = (url) => ({ delivery: { mode: "webhook", url, secret: SECRET } });
  await refuses(w.subscribe({ arguments: { page_id: PAGE.replace("1", "9") } }), "forbidden");
  await refuses(w.subscribe({ name: "page.updated", arguments: { page_id: SHARED } }), "forbidden");
  await refuses(w.subscribe({ name: "page.shared" }), "not_found", { kind: "event" });
  await refuses(w.subscribe({ arguments: { pageid: PAGE } }), "invalid_params");
  for (const url of [
    "http://receiver.example.com/a",
    "https://127.0.0.1/a",
    "https://2130706433/a",
    "https://[::1]/a",
    "https://localhost/a",
    "https://db.internal/a",
    "https://receiver.example.com:8443/a",
    "https://pages.example/a",
    "https://user:pw@receiver.example.com/a",
  ])
    await refuses(w.subscribe(at(url)), "invalid_params");
  await refuses(
    w.subscribe({ delivery: { mode: "push", url: URL_A, secret: SECRET } }),
    "unsupported",
    { feature: "deliveryMode", value: "push" },
  );
  assert.deepEqual(w.sent, [], "no refused subscription reached the network");
  const closed = world(t, { config: {} });
  await refuses(closed.subscribe(), "unsupported");
  await closed.host.poll(closed.caller(), { name: "comment.created" });
});

test("a callback that fails its check gets nothing, and only a category is told", async (t) => {
  for (const [reply, reason] of [
    [{ status: 200, text: '{"challenge":"wrong"}' }, "challenge_failed"],
    [{ status: 200, text: "not json" }, "challenge_failed"],
    [{ status: 302 }, "http_4xx"],
    [{ status: 500 }, "http_5xx"],
    [{ failure: "timeout" }, "timeout"],
  ]) {
    const w = world(t);
    w.endpoint.reply = () => reply;
    await refuses(w.subscribe(), "callback_endpoint", { reason });
    await w.comment(PAGE, "t1", "m1");
    await w.run();
    assert.equal(w.events().length, 0);
  }
});

test("challenges are cached per callback and limited per minute", async (t) => {
  const w = world(t);
  await w.subscribe();
  await w.subscribe({ arguments: { page_id: PAGE } });
  assert.equal(w.sent.length, 1);
  const to = (n) =>
    w.subscribe({
      delivery: { mode: "webhook", url: `https://receiver.example.com/${n}`, secret: SECRET },
    });
  for (let n = 1; n < eventBounds.challengesPerMinute; n++) await to(n);
  await refuses(to(99), "resource_exhausted");
  w.clock.now += 60_001;
  await to(99);
});

test("a failed delivery retries under one id, then is abandoned and reported once", async (t) => {
  const w = world(t);
  await w.subscribe();
  w.endpoint.reply = () => ({ status: 503 });
  await w.comment(PAGE, "t1", "m1");
  await w.run(15 * 60_000);
  const tries = w.events();
  assert.equal(tries.length, WEBHOOK_ATTEMPTS);
  assert.equal(new Set(tries.map(({ headers }) => headers["webhook-id"])).size, 1);
  assert.equal(
    new Set(tries.map(({ headers }) => headers["webhook-timestamp"])).size,
    WEBHOOK_ATTEMPTS,
    "each attempt is signed afresh",
  );
  assert.equal((await w.subscribe()).truncated, true);
  assert.equal((await w.subscribe()).truncated, false);
});

test("410 drops one message without a gap", async (t) => {
  const w = world(t);
  await w.subscribe();
  w.endpoint.reply = () => ({ status: 410 });
  await w.comment(PAGE, "t1", "m1");
  await w.run(60 * 60_000);
  assert.equal(w.events().length, 1);
  const { truncated, deliveryStatus } = await w.subscribe({}, { beta: true });
  assert.equal(truncated, false);
  assert.deepEqual([deliveryStatus.lastError, deliveryStatus.lastDeliveryAt], [null, null]);
});

test("a cursor never passes a message still on its way", async (t) => {
  const w = world(t);
  const { cursor: start } = await w.subscribe();
  const failing = new Set(["m1"]);
  w.endpoint.reply = ({ body }) => ({ status: failing.has(body.data.message_id) ? 503 : 200 });
  await w.comment(PAGE, "t1", "m1");
  await w.run();
  await w.comment(SECOND, "t2", "m2");
  await w.run();
  const second = w.events().find(({ body }) => body.data.message_id === "m2");
  assert.equal(second.body.cursor, start);
  assert.equal((await w.subscribe()).cursor, start);
  failing.clear();
  await w.run(WEBHOOK_RETRY_DELAYS_MS[0]);
  assert.equal(w.events().at(-1).body.data.message_id, "m1");
  assert.notEqual((await w.subscribe()).cursor, start);
});

test("queued messages survive a restart, even one lost mid-request", async (t) => {
  const w = world(t);
  await w.subscribe();
  await w.comment(PAGE, "t1", "m1");
  w.endpoint.reply = () => new Promise(() => {});
  void w.host.deliver();
  while (!w.events().length) await new Promise((resolve) => setImmediate(resolve));
  w.restart();
  w.endpoint.reply = () => ({ status: 200 });
  await w.host.deliver();
  assert.equal(w.events().length, 1, "the attempt may still be out");
  await w.run(61_000);
  assert.equal(w.events().length, 2);
  assert.equal(w.events()[0].headers["webhook-id"], w.events()[1].headers["webhook-id"]);
});

test("unsubscribing ends delivery, a message in flight included", async (t) => {
  const w = world(t);
  await w.subscribe();
  await w.comment(PAGE, "t1", "m1");
  const params = { name: "comment.created", arguments: {}, delivery: { url: URL_A } };
  w.endpoint.reply = async () => {
    await w.host.unsubscribe(w.caller(), params);
    return { status: 503 };
  };
  await w.run(60 * 60_000);
  assert.equal(w.events().length, 1);
  assert.deepEqual(await w.host.unsubscribe(w.caller(), params), {});
  await refuses(w.host.unsubscribe(w.caller({ beta: true }), params), "not_found", {
    kind: "subscription",
  });
});

test("another account can't end or see a subscription", async (t) => {
  const w = world(t);
  const mine = await w.subscribe();
  await w.host.unsubscribe(w.caller({ principal: OTHER }), {
    name: "comment.created",
    arguments: {},
    delivery: { url: URL_A },
  });
  await w.comment(PAGE, "t1", "m1");
  await w.run();
  assert.equal(w.events()[0].headers["X-MCP-Subscription-Id"], mine.id);
});

test("a revoked grant ends its subscriptions before anything is sent", async (t) => {
  for (const beta of [false, true]) {
    const w = world(t);
    await w.subscribe({}, { beta });
    w.grants.active = async () => false;
    await w.comment(PAGE, "t1", "m1");
    await w.run(60 * 60_000);
    assert.equal(w.events().length, 0);
    assert.deepEqual(
      w.sent.slice(1).map(({ body }) => body.type),
      beta ? ["terminated"] : [],
      "the draft has no such message",
    );
  }
});

test("a grant check with no answer waits without using an attempt", async (t) => {
  const w = world(t);
  await w.subscribe();
  let down = true;
  w.grants.active = async () => {
    if (down) throw Error("D1 is down");
    return true;
  };
  await w.comment(PAGE, "t1", "m1");
  await w.run(10 * 60_000);
  assert.equal(w.events().length, 0);
  assert.ok(w.errors.length);
  down = false;
  await w.run(eventBounds.recheckMs);
  assert.equal(w.events().length, 1);
});

test("a refresh during admission rechecks the new grant without spending an attempt", async (t) => {
  const w = world(t);
  await w.subscribe();
  await w.comment(PAGE, "t1", "m1");
  const checked = [];
  w.grants.active = async (id) => {
    checked.push(id);
    if (id === "grant-1") {
      await w.subscribe({}, { grantId: "grant-2" });
      return false;
    }
    return true;
  };
  await w.run();
  assert.equal(w.alarm.at, w.clock.now + eventBounds.recheckMs);
  assert.deepEqual(w.storage.rows("SELECT attempt FROM mcp_event_deliveries"), [{ attempt: 0 }]);
  await w.run(eventBounds.recheckMs);
  assert.deepEqual(checked, ["grant-1", "grant-2"]);
  assert.equal(w.events().length, 1);
});

test("a final control cannot extend the callback's lease", async (t) => {
  const w = world(t);
  await w.subscribe({ ttlMs: eventBounds.minLeaseMs }, { beta: true });
  w.clock.now += eventBounds.minLeaseMs - 1000;
  w.grants.active = async () => false;
  w.endpoint.reply = () => ({ status: 503 });
  await w.comment(PAGE, "t1", "m1");
  await w.run(WEBHOOK_RETRY_DELAYS_MS[0]);
  assert.deepEqual(
    w.sent.map(({ body }) => body.type),
    ["verification", "terminated"],
  );
  assert.deepEqual(w.storage.rows("SELECT id FROM mcp_event_subscriptions"), []);
  assert.deepEqual(w.storage.rows("SELECT message_id FROM mcp_event_deliveries"), []);
});

test("a subscription ends with its lease, and its secret goes with it", async (t) => {
  const w = world(t);
  const { refreshBefore } = await w.subscribe({ ttlMs: null }, { grantId: null });
  assert.equal(Date.parse(refreshBefore) - w.clock.now, eventBounds.otherLeaseMs);
  await w.run(eventBounds.otherLeaseMs);
  assert.deepEqual(w.storage.rows("SELECT id FROM mcp_event_subscriptions"), []);
  await w.comment(PAGE, "t1", "m1");
  await w.run(60_000);
  assert.equal(w.events().length, 0);
  const short = await w.subscribe({ ttlMs: 1 });
  assert.equal(Date.parse(short.refreshBefore) - w.clock.now, eventBounds.minLeaseMs);
});

test("a lapsed subscription replays from the client's cursor", async (t) => {
  const w = world(t);
  const { cursor } = await w.subscribe({}, { grantId: null });
  w.clock.now += eventBounds.otherLeaseMs + 1;
  await w.comment(PAGE, "t1", "m1");
  const back = await w.subscribe({ cursor });
  assert.deepEqual([back.truncated, back.cursor], [false, cursor]);
  await w.run();
  assert.equal(w.events()[0].body.data.message_id, "m1");
});

test("a new secret signs beside the old one, for a while", async (t) => {
  const w = world(t);
  await w.subscribe();
  const next = secretOf(9);
  await w.subscribe({ delivery: { mode: "webhook", url: URL_A, secret: next } });
  await w.comment(PAGE, "t1", "m1");
  await w.run();
  assert.ok(verifies(w.events()[0], next) && verifies(w.events()[0], SECRET));
  w.clock.now += eventBounds.rotationMs;
  await w.comment(PAGE, "t1", "m2");
  await w.run();
  assert.ok(verifies(w.events()[1], next) && !verifies(w.events()[1], SECRET));
});

test("an account holds a bounded number of subscriptions and messages", async (t) => {
  const w = world(t);
  for (let n = 0; n < eventBounds.subscriptions; n++)
    await w.subscribe(
      {
        arguments: { page_id: PAGE.replace(/^0{8}|^00000001/, String(n).padStart(8, "0")) },
      },
      { owns: async () => true },
    );
  await refuses(w.subscribe(), "resource_exhausted", {
    limit: "subscriptions",
    max: eventBounds.subscriptions,
  });
  const full = world(t);
  await full.subscribe({ arguments: { page_id: PAGE } });
  for (let n = 0; n < PENDING_MAX + 5; n++) await full.comment(PAGE, "t1", `m${n}`);
  assert.equal(
    full.storage.rows("SELECT count(*) AS n FROM mcp_event_deliveries")[0].n,
    PENDING_MAX,
  );
  assert.equal((await full.subscribe({ arguments: { page_id: PAGE } })).truncated, true);
});

test("page.updated names each new content time once", async (t) => {
  const w = world(t);
  await w.subscribe({ name: "page.updated" });
  const update = (updatedAt) =>
    w.host.pageUpdated({ pageId: PAGE, title: "Launch plan", updatedAt });
  await update("2026-12-24T12:01:00.000Z");
  await update("2026-12-24T12:01:00.000Z");
  await w.run();
  assert.deepEqual(
    w.events().map(({ body }) => [body.name, body.timestamp, body.data]),
    [
      [
        "page.updated",
        "2026-12-24T12:01:00.000Z",
        {
          page_id: PAGE,
          page_title: "Launch plan",
          url: `https://pages.example/p/${PAGE}/Launch-plan`,
          updated_at: "2026-12-24T12:01:00.000Z",
        },
      ],
    ],
  );
});

test("a Page that leaves the inbox or is deleted takes its messages along", async (t) => {
  const w = world(t);
  await w.subscribe();
  await w.subscribe({ name: "page.updated" });
  const queued = () =>
    w.storage
      .rows("SELECT event FROM mcp_event_deliveries")
      .map(({ event }) => JSON.parse(JSON.parse(event).key)[0]);
  await w.comment(PAGE, "t1", "m1");
  await w.host.pageUpdated({ pageId: PAGE, title: "A", updatedAt: "2026-12-24T12:01:00.000Z" });
  applyInboxRemoval(w.storage, {
    page_id: PAGE,
    acl_revision: 1,
    lifecycle_revision: 2,
    revision: 99,
  });
  w.host.pageGone(PAGE, { deleted: false });
  assert.deepEqual(queued(), ["page"]);
  w.host.pageGone(PAGE, { deleted: true });
  assert.deepEqual(queued(), []);
  assert.deepEqual(w.storage.rows("SELECT page_id FROM mcp_event_pages"), []);
});

test("turning webhooks off holds what was waiting until they are back", async (t) => {
  const config = { ...env };
  const w = world(t, { config });
  await w.subscribe();
  await w.comment(PAGE, "t1", "m1");
  delete config.PAGES_OAUTH_METADATA_EGRESS;
  await w.run(60_000);
  assert.equal(w.events().length, 0);
  assert.ok(w.alarm.at >= w.clock.now + eventBounds.offMs - 60_000, "it does not spin");
  Object.assign(config, env);
  await w.run(eventBounds.offMs);
  assert.equal(w.events().length, 1);
});

test("project_id filters comment.created and page.updated to owned Project Pages, and terminates if deleted", async (t) => {
  const PROJECT = "prj_00000001-0000-4000-8000-000000000000";
  const OTHER_PROJECT = "prj_00000002-0000-4000-8000-000000000000";
  const w = world(t);
  w.projects.set(PROJECT, new Set([PAGE]));

  // Reject invalid project_id, both page_id+project_id, and unowned project_id.
  await refuses(w.subscribe({ arguments: { project_id: "not-a-project" } }), "invalid_params");
  await refuses(
    w.subscribe({ arguments: { page_id: PAGE, project_id: PROJECT } }),
    "invalid_params",
  );
  await refuses(w.subscribe({ arguments: { project_id: OTHER_PROJECT } }), "forbidden");

  // Poll filters cleanly to PROJECT's pages even when other pages have newer/earlier activity.
  const start = await w.host.poll(w.caller(), {
    name: "comment.created",
    arguments: { project_id: PROJECT },
    cursor: null,
  });
  await w.comment(SECOND, "t-other", "m-other");
  await w.comment(PAGE, "t-proj", "m-proj");
  const polled = await w.host.poll(w.caller(), {
    name: "comment.created",
    arguments: { project_id: PROJECT },
    cursor: start.cursor,
  });
  assert.deepEqual(
    polled.events.map((e) => e.data.page_id),
    [PAGE],
  );

  // Webhook subscription delivers only matching Project events for both event types.
  await w.subscribe(
    { name: "comment.created", arguments: { project_id: PROJECT } },
    { beta: true },
  );
  await w.subscribe({ name: "page.updated", arguments: { project_id: PROJECT } }, { beta: true });
  await w.comment(SECOND, "t-other-2", "m-other-2");
  await w.comment(PAGE, "t-proj-2", "m-proj-2");
  await w.host.pageUpdated({
    pageId: SECOND,
    title: "Outside",
    updatedAt: "2026-12-24T12:02:00.000Z",
  });
  await w.host.pageUpdated({
    pageId: PAGE,
    title: "Inside",
    updatedAt: "2026-12-24T12:03:00.000Z",
  });
  await w.run();
  assert.deepEqual(
    w
      .events()
      .map(({ body }) => [body.name, body.data.page_id])
      .sort(),
    [
      ["comment.created", PAGE],
      ["page.updated", PAGE],
    ],
  );

  // Neither subscription needs another publication to learn of the deletion.
  w.projects.delete(PROJECT);
  await w.host.projectGone(PROJECT);
  await w.host.projectGone(PROJECT);
  w.restart();
  await w.run();
  const ended = w.sent.filter(({ body }) => body.type === "terminated");
  assert.equal(ended.length, 2);
  assert.equal(new Set(ended.map(({ headers }) => headers["X-MCP-Subscription-Id"])).size, 2);
  for (const call of ended) assert.ok(verifies(call, SECRET));
  assert.deepEqual(w.storage.rows("SELECT id FROM mcp_event_subscriptions"), []);
});

test("a Project lookup failure defers only its own publication, across restart", async (t) => {
  const project_id = "prj_00000001-0000-4000-8000-000000000000";
  const w = world(t);
  w.projects.set(project_id, new Set([PAGE]));
  await w.subscribe({ arguments: { project_id } }, { beta: true });
  await w.subscribe({ arguments: { page_id: SECOND } });
  const get = t.mock.method(w.projects, "get", () => {
    throw Error("unavailable");
  });
  await w.comment(PAGE, "t1", "deferred");
  await w.comment(SECOND, "t2", "immediate");
  await w.run();
  const messages = () => w.events().map(({ body }) => body.data.message_id);
  assert.deepEqual(messages(), ["immediate"]);
  assert.equal(w.alarm.at, w.clock.now + eventBounds.recheckMs);
  get.mock.restore();
  w.restart();
  await w.run(eventBounds.recheckMs);
  assert.deepEqual(messages(), ["immediate", "deferred"]);
  assert.ok(!w.sent.some(({ body }) => body.type === "terminated"));
});

test("beta webhook subscribers receive a signed gap envelope on overflow or abandonment; draft never does", async (t) => {
  const beta = world(t);
  await beta.subscribe({ arguments: { page_id: PAGE } }, { beta: true });
  beta.endpoint.reply = () => ({ status: 503 });
  await beta.comment(PAGE, "t1", "m1");
  // Exhaust all 5 attempts so m1 is abandoned and skipped flips to 1.
  let gapSent = false;
  beta.endpoint.reply = ({ body }) => {
    if (body.type === "gap") {
      gapSent = true;
      return { status: 204 };
    }
    return { status: 503 };
  };
  await beta.run(10 * 60_000);
  assert.equal(gapSent, true, "beta receives signed gap envelope");
  const gapCall = beta.sent.find(({ body }) => body.type === "gap");
  assert.match(gapCall.headers["webhook-id"], /^msg_gap_/);
  assert.equal(verifies(gapCall, SECRET), true);
  assert.match(gapCall.body.cursor, /^e1-/);
  // Gap was acknowledged (204), so the next refresh does not re-report truncated.
  assert.equal(
    (await beta.subscribe({ arguments: { page_id: PAGE } }, { beta: true })).truncated,
    false,
  );

  // A transiently failing control uses the same bounded, durable retry as an event.
  const failedGap = world(t);
  await failedGap.subscribe({ arguments: { page_id: PAGE } }, { beta: true });
  failedGap.endpoint.reply = ({ body }) => ({ status: body.type === "gap" ? 503 : 413 });
  await failedGap.comment(PAGE, "t1", "m1");
  await failedGap.run();
  failedGap.restart();
  await failedGap.run(10 * 60_000);
  const attempts = failedGap.sent.filter(({ body }) => body.type === "gap");
  assert.equal(attempts.length, WEBHOOK_ATTEMPTS);
  assert.equal(new Set(attempts.map(({ headers }) => headers["webhook-id"])).size, 1);
  assert.equal(
    new Set(attempts.map(({ headers }) => headers["webhook-timestamp"])).size,
    WEBHOOK_ATTEMPTS,
  );
  for (const call of attempts) assert.ok(verifies(call, SECRET));
  const refreshed = await failedGap.subscribe({ arguments: { page_id: PAGE } }, { beta: true });
  assert.equal(refreshed.truncated, true);

  // Draft (ChatGPT) never receives gap control envelopes; it learns via truncated on refresh.
  const draft = world(t);
  await draft.subscribe({ arguments: { page_id: PAGE } }, { beta: false });
  draft.endpoint.reply = () => ({ status: 503 });
  await draft.comment(PAGE, "t1", "m1");
  await draft.run(10 * 60_000);
  assert.equal(
    draft.sent.some(({ body }) => body.type === "gap"),
    false,
    "draft never receives gap envelope",
  );
  assert.equal(
    (await draft.subscribe({ arguments: { page_id: PAGE } }, { beta: false })).truncated,
    true,
  );
});

test("a gap settlement cannot acknowledge or postpone a newer overflow across refresh", async (t) => {
  for (const status of [204, 503]) {
    const w = world(t);
    const refresh = () => w.subscribe({}, { beta: true });
    await refresh();
    await w.comment(PAGE, "t", "first");
    w.endpoint.reply = ({ body }) => ({ status: body.type === "gap" ? status : 413 });
    await w.host.deliver(); // abandon the event
    let injected = false;
    w.endpoint.reply = async ({ body }) => {
      assert.equal(body.type, "gap");
      injected = true;
      assert.equal((await refresh()).truncated, true);
      for (let n = 0; n <= PENDING_MAX; n++) await w.comment(PAGE, "t", String(n));
      w.host.pageGone(PAGE, { deleted: true }); // only the new gap is due
      return { status };
    };
    await w.host.deliver();
    assert.equal(injected, true);
    assert.equal(w.alarm.at, w.clock.now);
    assert.equal((await refresh()).truncated, true);
    assert.equal((await refresh()).truncated, false);
  }
});

test("grant revocation replaces a pending gap with a retryable final notice, never another event", async (t) => {
  const w = world(t);
  await w.subscribe({}, { beta: true });
  w.endpoint.reply = ({ body }) => ({ status: body.type === "terminated" ? 503 : 413 });
  await w.comment(PAGE, "t", "m1");
  await w.host.deliver();
  w.grants.active = async () => false;
  await w.run();
  await w.comment(PAGE, "t", "m2");
  w.restart();
  w.endpoint.reply = () => ({ status: 204 });
  await w.run(WEBHOOK_RETRY_DELAYS_MS[0]);
  assert.deepEqual(
    w.sent.map(({ body }) => body.type ?? body.data.message_id),
    ["verification", "m1", "terminated", "terminated"],
  );
  assert.equal(w.sent[2].headers["webhook-id"], w.sent[3].headers["webhook-id"]);
  assert.deepEqual(w.storage.rows("SELECT id FROM mcp_event_subscriptions"), []);
});

test("an unrelated subscribe cannot replace a gap-only grant recheck", async (t) => {
  const w = world(t);
  await w.subscribe({}, { beta: true });
  await w.comment(PAGE, "t", "m");
  w.endpoint.reply = ({ body }) => ({ status: body.type === "gap" ? 204 : 413 });
  await w.host.deliver();
  let checks = 0;
  w.grants.active = async () => {
    if (++checks === 1) throw Error("unavailable");
    return true;
  };
  await w.host.deliver();
  assert.equal(w.alarm.at, w.clock.now + eventBounds.recheckMs);
  await w.subscribe({ arguments: { page_id: SECOND } }, { beta: true });
  assert.equal(w.alarm.at, w.clock.now + eventBounds.recheckMs);
  w.restart();
  await w.run(eventBounds.recheckMs);
  assert.equal(checks, 2);
  assert.equal(w.sent.filter(({ body }) => body.type === "gap").length, 1);
});

test("concurrent publish and unsubscribe while projectPages resolves produces no duplicate or orphaned deliveries", async (t) => {
  const PROJECT = "prj_00000003-0000-4000-8000-000000000000";
  const PROJECT_PAGE_2 = "00000004-0000-4000-8000-000000000000";
  const storage = sqliteObject(t);
  migrateCommentInbox(storage);
  const clock = { now: Date.parse("2026-12-24T12:00:00Z") };
  const alarm = { at: null };
  const sent = [];
  let releaseProjectLookup;
  let holdNextProjectLookup = false;
  const host = new EventsHost({
    storage,
    env,
    origin: () => "https://pages.example",
    arm: async (at) => void (alarm.at = at),
    grantActive: async () => true,
    projectPages: async (id) => {
      if (holdNextProjectLookup) {
        holdNextProjectLookup = false;
        await new Promise((resolve) => (releaseProjectLookup = resolve));
      }
      return id === PROJECT
        ? { pages: new Set([PAGE, PROJECT_PAGE_2]), current: () => true }
        : null;
    },
    now: () => clock.now,
    send: async (url, message) => {
      const body = JSON.parse(message.body);
      sent.push(body);
      return body.type === "verification"
        ? { status: 200, text: JSON.stringify({ challenge: body.challenge }) }
        : { status: 200 };
    },
  });
  const caller = {
    principal: ME,
    grantId: "grant-1",
    beta: true,
    owns: async () => true,
    confirm: async () => "ok",
  };
  await host.subscribe(caller, {
    name: "comment.created",
    arguments: { project_id: PROJECT },
    delivery: { mode: "webhook", url: URL_A, secret: SECRET },
  });
  await host.subscribe(caller, {
    name: "comment.created",
    arguments: { page_id: SECOND },
    delivery: { mode: "webhook", url: "https://receiver.example.com/hooks/b", secret: SECRET },
  });

  // Push two Project comments; hold the first publish's projectPages lookup while a second
  // publish completes AND the second subscription unsubscribes.
  const push = (pageId, threadId, messageId, rev) =>
    applyInboxPush(
      storage,
      {
        page_id: pageId,
        title: "Doc",
        acl_revision: 1,
        lifecycle_revision: 1,
        revision: rev,
        truncated: false,
        threads: [
          {
            thread_id: threadId,
            status: "open",
            quote: "q",
            opening: "o",
            message_count: 1,
            participating: true,
            actors: [person],
            last: {
              message_id: messageId,
              created_at: new Date(clock.now).toISOString(),
              author: person,
              preview: messageId,
            },
          },
        ],
      },
      { source: "owned" },
    );

  push(PAGE, "t1", "m1", 1);
  holdNextProjectLookup = true;
  const firstPublish = host.publish("comment.created");
  push(PROJECT_PAGE_2, "t2", "m2", 2);
  push(SECOND, "t3", "m3", 3);
  await host.publish("comment.created");
  await host.unsubscribe(caller, {
    name: "comment.created",
    arguments: { page_id: SECOND },
    delivery: { url: "https://receiver.example.com/hooks/b" },
  });
  releaseProjectLookup();
  await firstPublish;

  const deliveries = storage.sql
    .exec("SELECT subscription_id, position FROM mcp_event_deliveries ORDER BY position")
    .toArray();
  // Only the live Project subscription has deliveries, and m1/m2 are each queued once (no duplicates).
  const liveIds = storage.sql
    .exec("SELECT id FROM mcp_event_subscriptions")
    .toArray()
    .map((r) => r.id);
  assert.equal(liveIds.length, 1);
  assert.equal(deliveries.length, 2);
  assert.ok(deliveries.every((d) => d.subscription_id === liveIds[0]));
});

test("comment.created filters by mention and agent across poll and webhook, keeping non-owned webhooks text-free", async (t) => {
  const w = world(t);
  const caller = w.caller();
  const laptop = {
    principal: ME,
    displayName: "Me",
    driver: "API",
    agent: { name: "Laptop Bot" },
  };

  const pushThread = (pageId, source, rev, thread) =>
    applyInboxPush(
      w.storage,
      {
        page_id: pageId,
        title: "Doc",
        acl_revision: 1,
        lifecycle_revision: 1,
        revision: rev,
        truncated: false,
        threads: [thread],
      },
      { source },
    );

  // Start poll cursors and webhook subscriptions before comments arrive.
  const mentionCursor = (
    await w.host.poll(caller, { name: "comment.created", arguments: { mention: "@Laptop-Bot" } })
  ).cursor;
  const agentCursor = (
    await w.host.poll(caller, { name: "comment.created", arguments: { agent: "Laptop Bot" } })
  ).cursor;
  await w.host.subscribe(caller, {
    name: "comment.created",
    arguments: { mention: "laptop-bot" },
    delivery: { mode: "webhook", url: URL_A, secret: SECRET },
  });
  await w.host.subscribe(caller, {
    name: "comment.created",
    arguments: { agent: "laptop-bot" },
    delivery: { mode: "webhook", url: "https://receiver.example.com/hooks/b", secret: SECRET },
  });
  w.sent.length = 0;

  // 1. Owned Page: @laptop-bot mention.
  pushThread(PAGE, "owned", 1, {
    thread_id: "t-mention",
    status: "open",
    quote: "q1",
    opening: "o1",
    message_count: 1,
    participating: true,
    actors: [person],
    last: {
      message_id: "m1",
      created_at: new Date(w.clock.now).toISOString(),
      author: person,
      preview: "@laptop-bot check this",
      mentions: ["laptop-bot"],
    },
  });
  // 2. Owned Page: follow-up in a thread Laptop Bot already wrote in (no explicit @mention).
  pushThread(SECOND, "owned", 1, {
    thread_id: "t-bound",
    status: "open",
    quote: "q2",
    opening: "o2",
    message_count: 2,
    participating: true,
    actors: [person, laptop],
    last: {
      message_id: "m2",
      created_at: new Date(w.clock.now).toISOString(),
      author: person,
      preview: "Looks good, one more question",
    },
  });
  // 3. Shared (non-owned) Page: @laptop-bot mention.
  pushThread(SHARED, "shared", 1, {
    thread_id: "t-shared",
    status: "open",
    quote: "secret quote",
    opening: "secret opening",
    message_count: 1,
    participating: true,
    actors: [person],
    last: {
      message_id: "m3",
      created_at: new Date(w.clock.now).toISOString(),
      author: person,
      preview: "@laptop-bot secret",
      mentions: ["laptop-bot"],
    },
  });
  // 4. Owned Page: unrelated thread (neither mentions laptop-bot nor has laptop-bot as actor).
  pushThread(PAGE, "owned", 2, {
    thread_id: "t-mention",
    status: "open",
    quote: "q1",
    opening: "o1",
    message_count: 1,
    participating: true,
    actors: [person],
    last: {
      message_id: "m1",
      created_at: new Date(w.clock.now).toISOString(),
      author: person,
      preview: "@laptop-bot check this",
      mentions: ["laptop-bot"],
    },
  });

  await w.host.publish("comment.created");
  await w.run();

  // Poll with `mention`: sees m1 and m3 (with mentions populated because access is confirmed).
  const mentionPolled = await w.host.poll(caller, {
    name: "comment.created",
    arguments: { mention: "@Laptop-Bot" },
    cursor: mentionCursor,
  });
  assert.deepEqual(
    mentionPolled.events.map((e) => e.data.message_id),
    ["m1", "m3"],
  );
  assert.deepEqual(mentionPolled.events[0].data.mentions, ["laptop-bot"]);
  assert.deepEqual(mentionPolled.events[1].data.mentions, ["laptop-bot"]);

  // Poll with `agent`: sees m1, m2 (thread-bound via actors), and m3.
  const agentPolled = await w.host.poll(caller, {
    name: "comment.created",
    arguments: { agent: "Laptop Bot" },
    cursor: agentCursor,
  });
  assert.deepEqual(
    agentPolled.events.map((e) => e.data.message_id),
    ["m1", "m2", "m3"],
  );
  assert.equal("mentions" in agentPolled.events[1].data, false);

  // Webhooks: URL_A (`mention`) got m1 + m3; URL_B (`agent`) got m1 + m2 + m3.
  const hookA = w
    .events()
    .filter((c) => c.url === URL_A)
    .map((c) => c.body.data);
  const hookB = w
    .events()
    .filter((c) => c.url === "https://receiver.example.com/hooks/b")
    .map((c) => c.body.data);
  assert.deepEqual(hookA.map((d) => d.message_id).sort(), ["m1", "m3"]);
  const hookA1 = hookA.find((d) => d.message_id === "m1");
  const hookA3 = hookA.find((d) => d.message_id === "m3");
  assert.deepEqual(hookA1.mentions, ["laptop-bot"]);
  // Non-owned webhook stays free of text, quote and mentions.
  assert.equal("mentions" in hookA3, false);
  assert.equal("text" in hookA3, false);
  assert.equal("quote" in hookA3, false);
  assert.deepEqual(hookB.map((d) => d.message_id).sort(), ["m1", "m2", "m3"]);

  // Refusals: both mention and agent together, or invalid handles.
  await assert.rejects(
    () =>
      w.host.poll(caller, {
        name: "comment.created",
        arguments: { mention: "laptop-bot", agent: "laptop-bot" },
      }),
    /not both/,
  );
  await assert.rejects(
    () => w.host.poll(caller, { name: "comment.created", arguments: { mention: "@@bad" } }),
    /mention/,
  );
  await assert.rejects(
    () => w.host.poll(caller, { name: "comment.created", arguments: { agent: "bad/slug" } }),
    /agent/,
  );
});

test("events/poll auto-migrates a v1 comment inbox before filtering by agent", async (t) => {
  const storage = sqliteObject(t);
  migrateObjectSchema(storage, {
    table: "comment_inbox_schema",
    migrations: COMMENT_INBOX_MIGRATIONS.filter((m) => m.version === 1),
  });
  storage.sql.exec(
    `INSERT INTO comment_inbox_pages (page_id, source, title, acl_revision, lifecycle_revision, revision, truncated, removed, purged, applied_at)
     VALUES (?, 'owned', 'Doc', 1, 1, 1, 0, 0, 0, 1)`,
    PAGE,
  );
  storage.sql.exec(
    `INSERT INTO comment_inbox_threads (page_id, thread_id, status, quote, opening, message_count, participating, actors, last_message_id, last_created_at, last_author, last_principal, last_agent, last_preview, activity_seq)
     VALUES (?, 't-v1', 'open', 'q', 'o', 2, 1, ?, 'm-v1', '2026-12-24T12:00:00.000Z', ?, ?, 0, 'Follow-up', 1)`,
    PAGE,
    JSON.stringify([person, agent]),
    JSON.stringify(person),
    OTHER,
  );
  storage.sql.exec("UPDATE comment_inbox_state SET activity_seq = 1 WHERE id = 1");

  const host = new EventsHost({
    storage,
    env,
    origin: () => "https://pages.example",
    arm: async () => {},
    grantActive: async () => true,
    projectPages: async () => null,
    now: () => Date.parse("2026-12-24T12:05:00Z"),
    send: async () => ({ status: 200 }),
  });
  const caller = {
    principal: ME,
    grantId: "g1",
    owns: async () => true,
    confirm: async () => "ok",
  };
  const polled = await host.poll(caller, {
    name: "comment.created",
    arguments: { agent: "claude" },
    cursor: encodeCursor(0),
  });
  assert.deepEqual(
    polled.events.map((e) => e.data.message_id),
    ["m-v1"],
  );
});
