import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlStorage } from "./catalog-fixture.mjs";
import worker from "./index.ts";
import { world } from "./projects-fixture.mjs";
import { eventsExist } from "./mcp-event-store.ts";

// MCP Events through the real gateway and Catalog: the client's /mcp calls,
// the routes Page hosts report on, and the object's alarm.

const CALLBACK = "https://receiver.example.com/hooks/1";
const secret = `whsec_${Buffer.alloc(32, 5).toString("base64")}`;

async function eventsWorld(t) {
  const w = await world(t, { storage: () => new SqlStorage(t) });
  delete w.env.PAGES_COMMENT_INBOX;
  w.env.PAGES_OAUTH_METADATA_EGRESS = "public-https";
  w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN = "https://pages.invalid";
  const create = async () => {
    const created = await w.createPage({ title: "Plan", markdown: "We ship on Friday." });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await w.settle();
    return created.body;
  };
  const received = [];
  const passthrough = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (String(input?.url ?? input) !== CALLBACK) return passthrough(input, init);
    assert.equal(init.redirect, "manual");
    const body = JSON.parse(init.body);
    received.push({ body, headers: init.headers });
    return body.type === "verification"
      ? Response.json({ challenge: body.challenge })
      : new Response(null, { status: 204 });
  });
  const rpc = async (who, method, params = {}) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${w.token(who)}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      w.env,
    );
    return await response.json();
  };
  const catalog = () => w.env.CATALOGS.getByName(w.owner);
  const report = async (path, body) => {
    const response = await catalog().fetch(
      new Request(`https://pages.internal${path}`, { method: "POST", body: JSON.stringify(body) }),
    );
    assert.equal(response.status, 200, await response.clone().text());
  };
  const author = { principal: "user:fixture:guest", displayName: "Robin", driver: "Browser" };
  let revision = 0;
  const comment = (pageId, messageId) =>
    report("/internal/comment-inbox-push", {
      source: "owned",
      push: {
        page_id: pageId,
        title: "Plan",
        acl_revision: 1,
        lifecycle_revision: 1,
        revision: ++revision,
        truncated: false,
        threads: [
          {
            thread_id: "t1",
            status: "open",
            quote: "",
            opening: "Hello",
            message_count: 1,
            participating: false,
            actors: [author],
            last: {
              message_id: messageId,
              created_at: new Date().toISOString(),
              author,
              preview: "Ship it?",
            },
          },
        ],
      },
    });
  return { ...w, create, rpc, catalog, report, comment, received };
}
const delivery = { mode: "webhook", url: CALLBACK, secret };

test("a comment reaches a ChatGPT-style subscriber, and stops at unsubscribe", async (t) => {
  const w = await eventsWorld(t);
  const { page_id: pageId } = await w.create();
  const params = { name: "comment.created", arguments: { page_id: pageId }, delivery };
  const subscribed = await w.rpc("owner", "events/subscribe", { ...params, cursor: null });
  assert.match(subscribed.result?.id ?? "", /^sub_/, JSON.stringify(subscribed));
  assert.equal(w.received[0].body.type, "verification");

  await w.comment(pageId, "m1");
  const { storage } = w.catalog().ctx;
  assert.ok(storage.alarmAt !== null && storage.alarmAt <= Date.now());
  await w.catalog().alarm();
  assert.equal(w.received[1].body.data.text, "Ship it?");
  assert.equal(w.received[1].headers["X-MCP-Subscription-Id"], subscribed.result.id);

  assert.deepEqual((await w.rpc("owner", "events/unsubscribe", params)).result, {});
  await w.comment(pageId, "m2");
  await w.catalog().alarm();
  assert.equal(w.received.length, 2);
});

test("a content report is a page.updated event for the owner's poll", async (t) => {
  const w = await eventsWorld(t);
  const { page_id: pageId } = await w.create();
  const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
  await w.report("/internal/content-activity", { page_id: pageId, content_updated_at: at(-2) });
  assert.equal(eventsExist(w.catalog().ctx.storage), false, "nothing is kept before first use");
  const poll = async (cursor) =>
    (await w.rpc("owner", "events/poll", { name: "page.updated", cursor })).result;
  const { cursor } = await poll(null);
  const updated = at(-1);
  await w.report("/internal/content-activity", { page_id: pageId, content_updated_at: updated });
  await w.report("/internal/content-activity", { page_id: pageId, content_updated_at: updated });
  const { events } = await poll(cursor);
  assert.deepEqual(
    events.map(({ data }) => [data.page_id, data.updated_at]),
    [[pageId, updated]],
  );
});

test("a Page the caller can't open is refused, and no other route subscribes", async (t) => {
  const w = await eventsWorld(t);
  const { page_id: pageId } = await w.create();
  const refused = await w.rpc("stranger", "events/subscribe", {
    name: "comment.created",
    arguments: { page_id: pageId },
    delivery,
  });
  assert.equal(refused.error.code, -32024);
  assert.equal(w.received.length, 0);
  for (const operation of ["subscribe_events", "poll_events", "unsubscribe_events"]) {
    const direct = await w.call("owner", operation, { dialect: "draft", params: {} });
    assert.equal(direct.body.code, "unknown_operation");
  }
});

test("a Project's content document takes comment subscriptions but no page.updated", async (t) => {
  const w = await eventsWorld(t);
  const project = await w.createProject();
  const entries = await w.catalog().ctx.storage.list({ prefix: "page/" });
  const content = [...entries.values()].find((entry) => typeof entry.project_content === "string");
  assert.ok(content, `no content document for ${JSON.stringify(project)}`);
  const subscribe = (name) =>
    w.rpc("owner", "events/subscribe", {
      name,
      arguments: { page_id: content.page_id },
      delivery,
    });
  assert.equal((await subscribe("page.updated")).error.code, -32024);
  assert.ok((await subscribe("comment.created")).result);
});

test("project_id subscribes to comments and updates for Pages inside an owned Project", async (t) => {
  const w = await eventsWorld(t);
  const project = await w.createProject("Roadmap");
  const inProject = await w.createPage({ title: "Milestone", project_id: project.project_id });
  const outside = await w.createPage({ title: "Loose note" });
  await w.settle();

  // Stranger cannot watch owner's Project.
  const denied = await w.rpc("stranger", "events/subscribe", {
    name: "comment.created",
    arguments: { project_id: project.project_id },
    delivery,
  });
  assert.equal(denied.error.code, -32024);

  const sub = await w.rpc("owner", "events/subscribe", {
    name: "comment.created",
    arguments: { project_id: project.project_id },
    delivery,
    cursor: null,
  });
  assert.match(sub.result?.id ?? "", /^sub_/);
  await w.comment(outside.body.page_id, "m-outside");
  await w.comment(inProject.body.page_id, "m-inside");
  await w.catalog().alarm();

  const delivered = w.received.filter(({ body }) => !body.type);
  assert.deepEqual(
    delivered.map(({ body }) => [body.data.page_id, body.data.message_id]),
    [[inProject.body.page_id, "m-inside"]],
  );
});
