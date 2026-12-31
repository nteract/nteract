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
  const create = async (args = {}) => {
    const created = await w.createPage({ title: "Plan", markdown: "We ship on Friday.", ...args });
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
    if (body.type === "verification") {
      await w.hooks.verification?.();
      return Response.json({ challenge: body.challenge });
    }
    return new Response(null, { status: 204 });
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

test("Project replay matches polling after Pages move during callback verification", async (t) => {
  const w = await eventsWorld(t);
  const { project_id } = await w.createProject();
  const leaving = await w.create({ project_id });
  const entering = await w.create();
  const filter = { name: "comment.created", arguments: { project_id } };
  const poll = async (cursor) =>
    (await w.rpc("owner", "events/poll", { ...filter, cursor })).result;
  const { cursor } = await poll(null);
  const move = async (page_id, destination) => {
    const moved = await w.call("owner", "move_page", {
      page_id,
      project_id: destination,
      nonce: w.key(),
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
  };
  w.hooks.verification = async () => {
    await move(leaving.page_id, null);
    await move(entering.page_id, project_id);
    await w.comment(leaving.page_id, "m-left");
    await w.comment(entering.page_id, "m-joined");
  };
  const sub = await w.rpc("owner", "events/subscribe", { ...filter, cursor, delivery });
  assert.equal(sub.result?.truncated, false, JSON.stringify(sub));
  const { events } = await poll(cursor);
  assert.deepEqual(
    events.map(({ data }) => data.message_id),
    ["m-joined"],
  );
  await w.catalog().alarm();
  const delivered = w.received.filter(({ body }) => !body.type);
  assert.deepEqual(
    delivered.map(({ body }) => body.eventId),
    events.map(({ eventId }) => eventId),
  );
});

async function deleteProject(w, project_id) {
  const preview = await w.call("owner", "delete_project", { project_id, action: "preview" });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  return w.call("owner", "delete_project", {
    project_id,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: w.key(),
  });
}

for (const gate of ["on", "off"]) {
  test(`Project deletion removes both draft subscriptions without another event (gate ${gate})`, async (t) => {
    const w = await eventsWorld(t);
    const { project_id } = await w.createProject();
    for (const name of ["comment.created", "page.updated"]) {
      const sub = await w.rpc("owner", "events/subscribe", {
        name,
        arguments: { project_id },
        delivery,
      });
      assert.ok(sub.result?.id, JSON.stringify(sub));
    }
    w.env.PAGES_MCP_EVENTS = gate;
    const deleted = await deleteProject(w, project_id);
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.deepEqual(w.catalogStorage().rows("SELECT id FROM mcp_event_subscriptions"), []);
  });
}

test("an unrelated comment during a rolled-back Project deletion leaves the subscription live", async (t) => {
  const w = await eventsWorld(t);
  const { project_id, document_id } = await w.createProject();
  const outside = await w.create();
  const sub = await w.rpc("owner", "events/subscribe", {
    name: "comment.created",
    arguments: { project_id },
    delivery,
  });
  assert.ok(sub.result?.id, JSON.stringify(sub));
  const snapshot = await w.catalog().events().options.projectPages(project_id);
  assert.ok(snapshot.current());
  const content = w.page(document_id);
  const fetch = content.fetch.bind(content);
  t.mock.method(content, "fetch", async (request) => {
    if (new URL(request.url).pathname !== "/internal/trash") return fetch(request);
    // The Catalog has hidden the Project, but the content host can still refuse.
    assert.equal(snapshot.current(), false);
    await w.comment(outside.page_id, "m-outside");
    return Response.json({ code: "stale_revision" }, { status: 409 });
  });
  const refused = await deleteProject(w, project_id);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "purge_preview_invalid");
  await w.comment(document_id, "m-reopened");
  await w.catalog().alarm();
  const delivered = w.received.filter(({ body }) => !body.type);
  assert.deepEqual(
    delivered.map(({ body, headers }) => [body.data.message_id, headers["X-MCP-Subscription-Id"]]),
    [["m-reopened", sub.result.id]],
  );
});
