import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthFixture } from "../auth-fixtures.mjs";
import worker from "./index.ts";
import { world } from "./projects-fixture.mjs";
import { Bucket } from "./source-bucket-fixture.mjs";
import { catalogIndexTimeouts } from "./catalog-index.ts";
import { TOOL_REQUEST_TIMEOUT_MS } from "./tool-deadline.ts";

const pageId = "33333333-3333-4333-8333-333333333333";
const publicOrigin = "https://page10.runtimed.run";
const pageUrl = `${publicOrigin}/p/${pageId}`;
// A tool result's url carries the title's slug; a resource uri is the bare link.
const resultUrl = `${pageUrl}/Public-link`;

test("the tools/list set_source example saves CSV unchanged on the first edit", async (t) => {
  const w = await world(t);
  w.env.PAGES_ASSETS = new Bucket();
  w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN = "https://pages.invalid";
  const response = await worker.fetch(
    new Request("https://pages.invalid/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${w.token("owner")}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    w.env,
  );
  assert.equal(response.status, 200);
  const { result } = await response.json();
  const edit = result.tools.find((tool) => tool.name === "edit_page");
  const example = edit.description.match(/^set_source: (\{[^\n]*?\})/m);
  assert.ok(example);
  t.diagnostic(example[1]);
  const op = JSON.parse(example[1]);
  assert.equal(op.op, "set_source");
  assert.equal(op.media_type, "text/csv");

  const created = await w.mcp("owner", "create_page", { title: "CSV", nonce: w.key() });
  assert.equal(created.isError, false);
  const { page_id, revision } = created.body;
  const write = (operation) =>
    w.mcp("owner", "edit_page", { page_id, revision, nonce: w.key(), operations: [operation] });
  const saved = await write(op);
  assert.equal(saved.isError, false, JSON.stringify(saved.body));
  const read = await w.mcp("owner", "read_page", { page_id, source_id: op.source_id });
  assert.equal(read.isError, false);
  assert.equal(read.body.source.source_id, op.source_id);
  assert.equal(read.body.source.text, op.text);
  assert.equal(read.body.source.media_type, op.media_type);

  for (const bad of [
    { op: op.op, source_id: "missing", text: op.text },
    { ...op, source_id: "extra", type: "paragraph", view_type: "module" },
  ]) {
    const refused = await write(bad);
    assert.equal(refused.isError, true);
    assert.equal(refused.structured.code, "invalid_source");
  }
});

test("MCP gateway returns its normal error response when public origin is missing", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const env = { ...auth.env };
  delete env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN;
  const response = await worker.fetch(
    new Request("http://127.0.0.1:9477/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.apiKey()}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    env,
  );
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Pages request failed" });
});

test("an API key is not shown the sharing tools, and its sharing calls are refused before any host", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const calls = [];
  const env = {
    ...auth.env,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: publicOrigin,
    CATALOGS: {
      getByName: () => ({
        async fetch(request) {
          const body = await request.json();
          calls.push(body.operation);
          return Response.json({ revision: 3, members: {}, invites: [] });
        },
      }),
    },
  };
  const send = async (method, params = {}) => {
    const response = await worker.fetch(
      new Request("http://127.0.0.1:9477/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.apiKey()}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      env,
    );
    return (await response.json()).result;
  };
  const names = (await send("tools/list")).tools.map((tool) => tool.name);
  assert.ok(names.includes("edit_page"));
  for (const name of ["get_access", "manage_access"]) assert.ok(!names.includes(name), name);
  const read = await send("tools/call", {
    name: "get_access",
    arguments: { project_id: "prj_11111111-1111-4111-8111-111111111111" },
  });
  assert.equal(read.isError, true);
  assert.equal(read.structuredContent.code, "sharing_not_allowed");
  assert.match(read.structuredContent.error, /Share button in the browser/);
  // No scope would help this credential, so it gets no OAuth challenge.
  assert.equal(read._meta?.["mcp/www_authenticate"], undefined);
  assert.deepEqual(calls, []);
});

test("MCP gateway passes the configured public origin through a private HTTP tunnel", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const calls = [];
  const namespace = {
    getByName() {
      return {
        async fetch(request) {
          const { operation, arguments: args } = await request.json();
          calls.push({ operation, args });
          return Response.json(
            operation === "list_pages"
              ? { pages: [{ page_id: pageId, title: "Public link" }] }
              : { page_id: pageId, title: "Public link", blocks: [] },
          );
        },
      };
    },
  };
  const env = {
    ...auth.env,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: publicOrigin,
    CATALOGS: namespace,
    PAGES: namespace,
  };
  const rpc = async (method, params = {}) => {
    const response = await worker.fetch(
      new Request("http://127.0.0.1:9477/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.apiKey()}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Host: "untrusted.example",
          "X-Forwarded-Host": "also-untrusted.example",
          "X-Forwarded-Proto": "http",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      env,
    );
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  for (const [name, args] of [
    ["list_pages", {}],
    ["create_page", {}],
    ["read_page", { page_id: pageId }],
  ]) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert.equal(result.result.isError, undefined);
    const body = JSON.parse(result.result.content[0].text);
    assert.equal((body.pages?.[0] ?? body).url, resultUrl);
  }
  const resources = await rpc("resources/list");
  assert.equal(resources.result.resources[0].uri, pageUrl);
  const resource = await rpc("resources/read", { uri: pageUrl });
  assert.equal(resource.result.contents[0].uri, pageUrl);
  assert.equal(JSON.parse(resource.result.contents[0].text).page_id, pageId);
  assert.deepEqual(
    calls.map(({ operation }) => operation),
    ["list_pages", "create_page", "read_page", "list_pages", "read_page"],
  );
});

test("a tool request whose host never answers times out with advice that fits the request", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  let reached;
  const silent = {
    getByName: () => ({
      fetch() {
        reached();
        return new Promise(() => {});
      },
    }),
  };
  const env = {
    ...auth.env,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: publicOrigin,
    CATALOGS: silent,
    PAGES: silent,
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const headers = {
    Authorization: `Bearer ${auth.apiKey()}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const http = async (operation, args) => {
    const called = new Promise((resolve) => {
      reached = resolve;
    });
    const pending = worker.fetch(
      new Request("http://127.0.0.1:9477/api/tools", {
        method: "POST",
        headers,
        body: JSON.stringify({ operation, arguments: args }),
      }),
      env,
    );
    await called;
    t.mock.timers.tick(TOOL_REQUEST_TIMEOUT_MS);
    const response = await pending;
    assert.equal(response.status, 504, operation);
    return response.json();
  };
  const mcp = async (name, args) => {
    const called = new Promise((resolve) => {
      reached = resolve;
    });
    const pending = worker.fetch(
      new Request("http://127.0.0.1:9477/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      env,
    );
    await called;
    t.mock.timers.tick(TOOL_REQUEST_TIMEOUT_MS);
    const result = (await (await pending).json()).result;
    assert.equal(result.isError, true, name);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, name);
    return result.structuredContent;
  };
  const keyed = {
    page_id: pageId,
    nonce: "timeout-fixture",
    revision: "r1",
    operations: [],
  };
  const { nonce: _nonce, ...unkeyed } = keyed;
  for (const call of [http, mcp]) {
    // A write without a nonce has no receipt to replay, so a blind retry
    // after the host finished the work could apply it twice.
    const plain = await call("edit_page", unkeyed);
    assert.equal(plain.code, "request_timeout");
    assert.equal(plain.retryable, false);
    assert.match(plain.error, /may still have completed. Read back and reconcile before retrying/);
    assert.doesNotMatch(plain.error, /retry the same request/);
    const comment = await call("manage_page_comment", {
      page_id: pageId,
      nonce: "timeout-comment",
      action: "add",
      node_id: "2@ab",
      body: "Hi",
    });
    assert.equal(comment.retryable, true);
    // A write with a nonce replays its receipt; a read has nothing to repeat.
    const replayed = await call("edit_page", keyed);
    assert.equal(replayed.code, "request_timeout");
    assert.equal(replayed.retryable, true);
    assert.match(replayed.error, /same nonce and arguments/);
    const read = await call("read_page", { page_id: pageId });
    assert.equal(read.code, "request_timeout");
    assert.equal(read.retryable, true);
    const created = await call("create_page", { title: "T", nonce: "timeout-create" });
    assert.equal(created.retryable, true, "a create_page with a nonce replays its receipt");
    const unkeyedCreate = await call("create_page", { title: "T" });
    assert.equal(unkeyedCreate.retryable, false, "one without could make a second Page");
  }
  // A progress creation mints ids, so a repeat would start a second session;
  // a renewal or clear names its session and is safe (/api/tools).
  const creating = await http("report_page_progress", { page_id: pageId, message: "Working" });
  assert.equal(creating.code, "request_timeout");
  assert.equal(creating.retryable, false);
  assert.match(creating.error, /do not loop creating sessions/);
  assert.match(creating.error, /progress_id and lease_token, retry that session/);
  const renewing = await http("report_page_progress", {
    page_id: pageId,
    progress_id: "11111111-1111-4111-8111-111111111111",
    lease_token: "lease",
  });
  assert.equal(renewing.retryable, true);
  assert.match(renewing.error, /retry the same request/);
});

test("a registration whose Catalog never answers returns a retryable timeout", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  let reached;
  const called = new Promise((resolve) => {
    reached = resolve;
  });
  let signal;
  const env = {
    ...auth.env,
    CATALOGS: {
      getByName: () => ({
        fetch(request, init) {
          signal = init?.signal;
          reached();
          return new Promise(() => {});
        },
      }),
    },
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = worker.fetch(
    new Request("http://127.0.0.1:9477/api/pages/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.apiKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ page_id: pageId }),
    }),
    env,
  );
  await called;
  t.mock.timers.tick(TOOL_REQUEST_TIMEOUT_MS);
  const response = await pending;
  assert.equal(response.status, 504);
  const body = await response.json();
  assert.equal(body.code, "request_timeout");
  assert.equal(body.retryable, true);
  assert.equal(signal?.aborted, true, "the Catalog fetch is cancelled");
});

const parentId = "44444444-4444-4444-8444-444444444444";
const spaceId = "55555555-5555-4555-8555-555555555555";

/** A body that sends `prefix` and then stalls; `state.cancelled` records a
 * reader cancelling it. */
function stalledBody(prefix, state) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(prefix));
    },
    cancel() {
      state.cancelled = true;
    },
  });
}

const owner = "user:anaconda-fixture:owner-user";
/** A read_page result naming the owner whose Catalog records its location. */
const placedPage = () => JSON.stringify({ page_id: pageId, title: "Placed", _owner: owner });
/** The owner's Catalog: the Page sits under `parentId` in Project `spaceId`. */
const ownerCatalog = (seen = []) =>
  answer(async (name, request) => {
    seen.push({
      name,
      path: new URL(request.url).pathname,
      credential: request.headers.has("authorization") || request.headers.has("cookie"),
      body: await request.json(),
    });
    return Response.json({
      page_id: pageId,
      state: "active",
      parent_id: parentId,
      ancestors: [parentId],
      complete: true,
      space_id: spaceId,
    });
  });

function readPage(auth, env) {
  return worker.fetch(
    new Request("http://127.0.0.1:9477/api/tools", {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.apiKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "read_page", arguments: { page_id: pageId } }),
    }),
    env,
  );
}

const answer = (fetch) => ({ getByName: (name) => ({ fetch: (request) => fetch(name, request) }) });

test("a stalled read_page body times out and cancels its reader", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const stalled = {};
  let reached;
  const called = new Promise((resolve) => {
    reached = resolve;
  });
  const env = {
    ...auth.env,
    PAGES: answer(() => {
      reached();
      return new Response(stalledBody('{"page_id":', stalled));
    }),
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = readPage(auth, env);
  await called;
  t.mock.timers.tick(TOOL_REQUEST_TIMEOUT_MS);
  const response = await pending;
  assert.equal(response.status, 504);
  assert.equal((await response.json()).code, "request_timeout");
  assert.equal(stalled.cancelled, true, "the Page body reader is cancelled");
});

test("stalled breadcrumb and Project bodies end their reads and keep the location private", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  t.mock.method(console, "error", () => {});
  const verify = catalogIndexTimeouts.verify;
  catalogIndexTimeouts.verify = 50;
  t.after(() => {
    catalogIndexTimeouts.verify = verify;
  });
  const parent = {};
  const space = {};
  const seen = [];
  const env = {
    ...auth.env,
    PAGES: answer((name) =>
      name === pageId ? new Response(placedPage()) : new Response(stalledBody('{"title":', parent)),
    ),
    PROJECTS: answer(() => new Response(stalledBody('{"space_id":', space))),
    CATALOGS: ownerCatalog(seen),
  };
  const response = await readPage(auth, env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body._owner, undefined);
  // One host request to the owner's Catalog, without the caller's credential.
  assert.deepEqual(seen, [
    { name: owner, path: "/internal/location", credential: false, body: { page_id: pageId } },
  ]);
  assert.deepEqual(body.breadcrumbs, []);
  assert.equal(body.space_id, undefined, "an unreadable Space stays hidden");
  assert.equal(body.parent_id, undefined, "an unreadable parent stays hidden");
  assert.equal(JSON.stringify(body).includes(spaceId), false);
  assert.equal(JSON.stringify(body).includes(parentId), false);
  assert.equal(parent.cancelled, true);
  assert.equal(space.cancelled, true);
});

test("a location view that outlasts the tool deadline returns 504, not the raw location", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const verify = catalogIndexTimeouts.verify;
  catalogIndexTimeouts.verify = TOOL_REQUEST_TIMEOUT_MS * 2;
  t.after(() => {
    catalogIndexTimeouts.verify = verify;
  });
  let reached;
  const walking = new Promise((resolve) => {
    reached = resolve;
  });
  const env = {
    ...auth.env,
    PAGES: answer((name) => {
      if (name === pageId) return new Response(placedPage());
      // The parent answers slowly: later than the whole request may take.
      reached();
      return new Promise(() => {});
    }),
    CATALOGS: ownerCatalog(),
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = readPage(auth, env);
  await walking;
  t.mock.timers.tick(TOOL_REQUEST_TIMEOUT_MS);
  const response = await pending;
  assert.equal(response.status, 504);
  const text = await response.text();
  assert.match(text, /request_timeout/);
  assert.equal(text.includes(spaceId), false);
  assert.equal(text.includes(parentId), false);
  assert.equal(text.includes("Placed"), false);
});

test("a Page stub's thrown overload or transient error reaches HTTP and MCP callers as a retryable code", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  let thrown;
  const env = {
    ...auth.env,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: publicOrigin,
    PAGES: answer(() => Promise.reject(thrown)),
  };
  const mcpRead = async () => {
    const response = await worker.fetch(
      new Request("http://127.0.0.1:9477/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.apiKey()}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "read_page", arguments: { page_id: pageId } },
        }),
      }),
      env,
    );
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.isError, true);
    return result.structuredContent;
  };
  for (const [flags, code] of [
    [{ overloaded: true }, "page_busy"],
    [{ retryable: true }, "page_transient_failure"],
  ]) {
    thrown = Object.assign(Error("Durable Object infrastructure error"), flags);
    const response = await readPage(auth, env);
    assert.equal(response.status, 503, code);
    const body = await response.json();
    assert.equal(response.headers.get("retry-after"), String(body.retry_after_ms / 1000));
    assert.equal(body.code, code);
    assert.equal(body.retryable, true);
    const tool = await mcpRead();
    assert.equal(tool.code, code);
    assert.equal(tool.retryable, true);
  }
  // A plain thrown error keeps its old answer: a 500 server_error.
  thrown = Error("example error");
  const failed = await readPage(auth, env);
  assert.equal(failed.status, 500);
  const body = await failed.json();
  assert.equal(body.code, "server_error");
  assert.equal(body.retryable, undefined);
  const tool = await mcpRead();
  assert.equal(tool.code, "server_error");
  assert.equal(tool.retryable, undefined);
});

test("a transient failure is retryable only for a request that is safe to repeat", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  t.mock.method(console, "warn", () => {});
  const lost = () =>
    Promise.reject(Object.assign(Error("Network connection lost."), { retryable: true }));
  const env = {
    ...auth.env,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: publicOrigin,
    PAGES: answer(lost),
    CATALOGS: answer(lost),
  };
  const keyed = { nonce: "request-1" };
  const call = async (operation, args) => {
    const response = await worker.fetch(
      new Request("http://127.0.0.1:9477/api/tools", {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.apiKey()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ operation, arguments: args }),
      }),
      env,
    );
    assert.equal(response.status, 503, operation);
    const body = await response.json();
    assert.equal(body.code, "page_transient_failure", operation);
    return body;
  };
  const cases = [
    // Catalog operations
    ["list_pages", {}, true, /receipt replays/],
    ["create_page", { title: "New" }, false, /Read back and reconcile/],
    // Page operations
    ["read_page", { page_id: pageId }, true, /receipt replays/],
    ["edit_page", { page_id: pageId, operations: [] }, false, /Read back and reconcile/],
    ["report_page_progress", { page_id: pageId, message: "x" }, false, /do not loop/],
  ];
  for (const [operation, args, retryable, advice] of cases) {
    const body = await call(operation, args);
    assert.equal(body.retryable, retryable, operation);
    assert.match(body.error, advice, operation);
  }
  // A write that carries its nonce is safe to repeat.
  const repeated = await call("create_page", { title: "New", ...keyed });
  assert.equal(repeated.retryable, true);
  // A nonce outside the allowed bounds is refused, so it is never safe to repeat.
  const built = await call("create_page", {
    title: "New",
    nonce: "a".repeat(129),
  });
  assert.equal(built.retryable, false);
});

test("a stalled refusal body is cancelled at the tool deadline", async (t) => {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [operation, args] of [
    ["manage_page_comment", { page_id: pageId, action: "add", body: "Hi", nonce: "storage-test" }],
    ["create_page", { title: "New", nonce: "storage-test" }],
  ]) {
    const state = {};
    let reached;
    const reading = new Promise((resolve) => {
      reached = resolve;
    });
    const unavailable = answer(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"code":"page_busy",'));
            },
            pull() {
              reached();
            },
            cancel() {
              state.cancelled = true;
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
    );
    const pending = worker.fetch(
      new Request("http://127.0.0.1:9477/api/tools", {
        method: "POST",
        headers: { Authorization: `Bearer ${auth.apiKey()}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          operation,
          arguments: args,
        }),
      }),
      { ...auth.env, PAGES: unavailable, CATALOGS: unavailable },
    );
    await reading;
    t.mock.timers.tick(TOOL_REQUEST_TIMEOUT_MS);
    const response = await pending;
    assert.equal(response.status, 504);
    const body = await response.json();
    assert.equal(body.code, "request_timeout");
    // Each write carries a nonce, so its receipt replays.
    assert.equal(body.retryable, true);
    assert.equal(state.cancelled, true, operation);
  }
});
