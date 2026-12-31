// MCP Events at the /mcp edge: what each protocol era advertises, and how a
// host's answer reaches a client of each dialect. worker/mcp-events.test.mjs
// covers the events themselves.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { handleMcp } from "../mcp.ts";
import { EventsRefusal, refusalResponse } from "../worker/mcp-event-types.ts";

const env = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example",
  PAGES_OAUTH_METADATA_EGRESS: "public-https",
};
const EVENTS = "io.modelcontextprotocol/events";
const MODERN = "2026-07-28";
const LEGACY = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const noInvoke = async () => assert.fail("must not reach the host");

/** One request in an era: `legacy`, `modern`, or `beta`, which is modern
 * with the extension declared. */
async function rpc(era, method, params = {}, { invoke = noInvoke, config = env, headers } = {}) {
  const modern = era !== "legacy";
  const defaultMcpName =
    era === "beta" &&
    typeof params.name === "string" &&
    method !== "events/list" &&
    !(headers && Object.hasOwn(headers, "Mcp-Name"));
  const resolvedHeaders = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(modern && { "MCP-Protocol-Version": MODERN, "Mcp-Method": method }),
    ...(defaultMcpName && { "Mcp-Name": params.name }),
    ...headers,
  };
  for (const [key, value] of Object.entries(resolvedHeaders))
    if (value === undefined) delete resolvedHeaders[key];
  const response = await handleMcp(
    new Request("https://pages.example/mcp", {
      method: "POST",
      headers: resolvedHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          ...(modern && {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": MODERN,
              "io.modelcontextprotocol/clientInfo": { name: "edge", version: "1" },
              "io.modelcontextprotocol/clientCapabilities":
                era === "beta" ? { extensions: { [EVENTS]: {} } } : {},
            },
          }),
        },
      }),
    }),
    invoke,
    config,
  );
  return { status: response.status, ...(await response.json()) };
}
const initialize = (protocolVersion, config) =>
  rpc(
    "legacy",
    "initialize",
    { protocolVersion, capabilities: {}, clientInfo: { name: "edge", version: "1" } },
    { config },
  );

test("every protocol revision still opens, and differs only by the events key", async () => {
  const off = { ...env, PAGES_MCP_EVENTS: "false" };
  for (const version of LEGACY) {
    const { result } = await initialize(version);
    assert.equal(result.protocolVersion, version);
    const { events, ...rest } = result.capabilities;
    assert.deepEqual(events, {});
    const before = (await initialize(version, off)).result;
    assert.deepEqual({ ...result, capabilities: rest }, before);
  }
  const discovered = (await rpc("modern", "server/discover")).result.capabilities;
  assert.deepEqual(discovered.events, {});
  assert.deepEqual(discovered.extensions, { [EVENTS]: {} });
  for (const era of ["legacy", "modern"])
    assert.deepEqual(
      (await rpc(era, "tools/list")).result.tools,
      (await rpc(era, "tools/list", {}, { config: off })).result.tools,
      "events add nothing to the tool catalog",
    );
});

test("the official client connects in both eras and lists tools", async () => {
  for (const mode of ["legacy", "auto"]) {
    const client = new Client({ name: "edge", version: "1" }, { versionNegotiation: { mode } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://pages.example/mcp"), {
        fetch: (url, init) => handleMcp(new Request(url, init), noInvoke, env),
      }),
    );
    const { tools } = await client.listTools();
    assert.ok(
      tools.some(({ name }) => name === "read_page"),
      mode,
    );
    await client.close();
  }
});

test("with events off nothing is advertised and every method is unknown", async () => {
  const config = { ...env, PAGES_MCP_EVENTS: "off" };
  assert.deepEqual((await initialize("2025-06-18", config)).result.capabilities, {
    tools: {},
    resources: {},
  });
  for (const method of ["events/list", "events/poll", "events/subscribe", "events/unsubscribe"])
    for (const era of ["legacy", "modern"])
      assert.equal((await rpc(era, method, { name: "x" }, { config })).error.code, -32601, method);
});

test("events/stream is not offered", async () => {
  assert.equal((await rpc("beta", "events/stream", { name: "page.updated" })).error.code, -32601);
});

test("events/list offers what the deployment can deliver", async () => {
  const names = ({ result }) => result.events.map(({ name, delivery }) => [name, delivery]);
  const both = ["webhook", "poll"];
  for (const era of ["legacy", "modern", "beta"])
    assert.deepEqual(names(await rpc(era, "events/list")), [
      ["comment.created", both],
      ["page.updated", both],
    ]);
  const { PAGES_OAUTH_METADATA_EGRESS: _, ...closed } = env;
  assert.deepEqual(names(await rpc("beta", "events/list", {}, { config: closed })), [
    ["comment.created", ["poll"]],
    ["page.updated", ["poll"]],
  ]);
  assert.deepEqual(
    names(await rpc("beta", "events/list", {}, { config: { ...env, PAGES_COMMENT_INBOX: "off" } })),
    [["page.updated", both]],
  );
});

test("event schemas stay in the portable JSON Schema subset", async () => {
  const listed = (await rpc("legacy", "events/list")).result;
  const text = JSON.stringify(listed);
  assert.doesNotMatch(text, /"(oneOf|anyOf|allOf|const|\$ref)"/);
  assert.ok(text.length < 4_500, `the event catalog is ${text.length} characters`);
  for (const entry of listed.events)
    assert.equal(entry.inputSchema.properties.project_id?.type, "string", entry.name);
});

test("a call reaches the host with its dialect and its params", async () => {
  const params = { name: "comment.created", arguments: {} };
  for (const [era, dialect] of [
    ["legacy", "draft"],
    ["modern", "draft"],
    ["beta", "beta"],
  ])
    for (const [method, operation] of [
      ["events/poll", "poll_events"],
      ["events/subscribe", "subscribe_events"],
      ["events/unsubscribe", "unsubscribe_events"],
    ]) {
      const calls = [];
      const { result } = await rpc(era, method, params, {
        invoke: async (name, args, options) => {
          calls.push([name, args.dialect, args.params.name, options.kind]);
          return Response.json({ cursor: "e1-4" });
        },
      });
      assert.deepEqual(calls, [[operation, dialect, "comment.created", "event"]]);
      assert.equal(result.cursor, "e1-4");
      if (era !== "legacy") assert.equal(result.resultType, "complete");
    }
});

test("refusals become the dialect's error codes", async () => {
  const refused = (era, kind, data) =>
    rpc(
      era,
      "events/subscribe",
      { name: "comment.created" },
      {
        invoke: async () => refusalResponse(new EventsRefusal(kind, "No", data)),
      },
    );
  for (const [kind, code] of [
    ["invalid_params", -32602],
    ["not_found", -32023],
    ["forbidden", -32024],
    ["resource_exhausted", -32025],
    ["unsupported", -32026],
  ])
    for (const era of ["legacy", "beta"])
      assert.equal((await refused(era, kind)).error.code, code, `${era} ${kind}`);
  const data = { reason: "timeout" };
  const beta = (await refused("beta", "callback_endpoint", data)).error;
  assert.deepEqual([beta.code, beta.data], [-32027, data]);
  const draft = (await refused("legacy", "callback_endpoint", data)).error;
  assert.deepEqual([draft.code, draft.data], [-32015, data]);
});

test("a host failure is an internal error that repeats nothing the host said", async () => {
  const { error } = await rpc(
    "beta",
    "events/poll",
    { name: "comment.created" },
    {
      invoke: async () =>
        Response.json(
          { error: "poll_events at 10.0.0.1", code: "request_timeout" },
          { status: 504 },
        ),
    },
  );
  assert.equal(error.code, -32603);
  assert.doesNotMatch(error.message, /10\.0|poll_events/);
});

test("Mcp-Name is required for beta clients and optional for draft clients", async () => {
  const invoke = async () => Response.json({});
  const poll = (era, headers, params = { name: "page.updated" }) =>
    rpc(era, "events/poll", params, { invoke, headers });
  // Beta (io.modelcontextprotocol/events): required per SEP-3415 with HTTP 400 + mismatch data.
  const missing = await poll("beta", { "Mcp-Name": undefined });
  assert.equal(missing.status, 400);
  assert.equal(missing.error.code, -32020);
  assert.equal(missing.error.data.mismatch.header, "(missing)");
  assert.ok((await poll("beta", { "Mcp-Name": "page.updated" })).result);
  assert.ok((await poll("beta", { "Mcp-Name": `=?base64?${btoa("page.updated")}?=` })).result);
  const badBase64 = await poll("beta", { "Mcp-Name": "=?base64?!!!?=" });
  assert.equal(badBase64.status, 400);
  assert.equal(badBase64.error.code, -32020);
  const mismatched = await poll("beta", { "Mcp-Name": "comment.created" });
  assert.equal(mismatched.status, 400);
  assert.equal(mismatched.error.code, -32020);
  assert.equal(mismatched.error.data.mismatch.header, "comment.created");
  // When params.name is absent, Mcp-Name is not required so the host can return not_found (-32023).
  const noName = await rpc(
    "beta",
    "events/poll",
    {},
    {
      headers: { "Mcp-Name": undefined },
      invoke: async () => refusalResponse(new EventsRefusal("not_found", "Unknown event")),
    },
  );
  assert.equal(noName.error.code, -32023);
  // Modern draft (e.g. ChatGPT over 2026-07-28): omitted allowed, mismatch rejected with HTTP 400.
  assert.ok((await poll("modern")).result);
  assert.ok((await poll("modern", { "Mcp-Name": "page.updated" })).result);
  const draftMismatch = await poll("modern", { "Mcp-Name": "comment.created" });
  assert.equal(draftMismatch.status, 400);
  assert.equal(draftMismatch.error.code, -32020);
});
