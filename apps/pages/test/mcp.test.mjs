import assert from "node:assert/strict";
import { test } from "node:test";
import { SEARCH_TOOL, handleMcp as handleMcpRequest, listedTools, tools } from "../mcp.ts";
import { PAGES_BUILD } from "../shared/build-identity.ts";
import { PRODUCT_NAME } from "../shared/product.ts";
import { logUsage } from "../worker/usage.ts";
const env = { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example" };
const handleMcp = (request, invoke, options) => handleMcpRequest(request, invoke, env, options);
const request = (method, params = {}, id = 1) =>
  new Request("http://127.0.0.1:9477/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "untrusted.example",
      "X-Forwarded-Host": "also-untrusted.example",
      "X-Forwarded-Proto": "http",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

/** The catalog of a connection a person granted `pages:share`. */
const opted = { canShare: true };

test("patch_page is an unknown tool", async () => {
  const response = await handleMcp(
    request("tools/call", { name: "patch_page", arguments: {} }),
    async () => assert.fail("unknown tool must not run"),
  );
  const result = (await response.json()).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /unknown/i);
});

test("tool schemas use only the JSON Schema subset clients forward as written", () => {
  const refused = ["oneOf", "anyOf", "allOf", "not", "const", "$ref", "$defs", "definitions"];
  const visit = (schema, path) => {
    for (const keyword of refused)
      assert.equal(Object.hasOwn(schema, keyword), false, `${path} uses ${keyword}`);
    const types = [schema.type].flat();
    assert.equal(typeof types[0], "string", `${path} states no type`);
    assert.ok(
      types[0] !== "null" && (types.length === 1 || (types.length === 2 && types[1] === "null")),
      `${path} type`,
    );
    // Gemini refuses a nullable enum: a clearable enum names CLEAR instead.
    if (schema.enum)
      assert.ok(
        types.length === 1 && !schema.enum.includes(null),
        `${path} is a nullable enum; use CLEAR`,
      );
    for (const [name, property] of Object.entries(schema.properties ?? {}))
      visit(property, `${path}.${name}`);
    if (schema.items) visit(schema.items, `${path}[]`);
    if (typeof schema.additionalProperties === "object")
      visit(schema.additionalProperties, `${path}.additionalProperties`);
  };
  for (const tool of listedTools({}, opted)) visit(tool.inputSchema, tool.name);
});

// Every client reads the whole catalog into its context before its first call,
// so the catalog has a budget in characters of JSON. The budget is a round
// number with room under it: a change that adds a sentence to a description
// does not edit this line. Raise it only as a decision about what agents pay.
// Connections a person granted sharing carry two more tools and pay for them.
// Both budgets include human-readable tool `title` fields (MCP 2025-06-18+)
// and room for read_page projection choices and edit guidance.
const TOOL_CATALOG_BUDGET = 24_850;
const SHARING_CATALOG_BUDGET = 26_350;
const INSTRUCTIONS_BUDGET = 1_400;

test("read_asset and replace_match name the IDs agents need", () => {
  const asset = tools.find((tool) => tool.name === "read_asset");
  assert.match(asset.description, /exactly one asset_id or source_id.*read_page sources:true/);
  const edit = tools.find((tool) => tool.name === "edit_page");
  assert.match(edit.description, /replace_match: node_id \+ match_text/);
});

test("read_page points agents to live values and keeps authoring reads explicit", () => {
  const read = tools.find((tool) => tool.name === "read_page");
  assert.match(read.description, /live values.*projection: "annotated"/);
  assert.match(
    read.inputSchema.properties.projection.description,
    /Default annotated.*Use markdown for edits/,
  );
});

test("set_source guidance distinguishes updates from new sources", () => {
  const edit = tools.find((tool) => tool.name === "edit_page");
  const source = edit.description.split("\n").find((line) => line.startsWith("set_source:"));
  assert.match(source, /source_revision required on update/);
});

test("set_view_state guidance distinguishes view persistence keys from channel value", () => {
  const edit = tools.find((tool) => tool.name === "edit_page");
  const state = edit.description.split("\n").find((line) => line.startsWith("set_view_state:"));
  assert.match(state, /view_id: .*persistence keys/);
  assert.match(state, /channel: .*patch:\{value:.*reset:\["value"\]/);
});

test("the tool catalog and instructions fit their budgets", async () => {
  for (const descriptor of listedTools({ PAGES_RENDER_LINKS: "true" }, opted)) {
    assert.equal(typeof descriptor.title, "string", `${descriptor.name} title`);
    assert.ok(descriptor.title.trim().length > 0, `${descriptor.name} non-empty title`);
  }
  for (const [label, config] of [
    ["default (search on)", {}],
    ["search off", { PAGES_SEARCH_INDEX: "false" }],
    ["render links on", { PAGES_RENDER_LINKS: "true" }],
  ])
    for (const [connection, options, budget] of [
      ["without sharing", {}, TOOL_CATALOG_BUDGET],
      ["with sharing", opted, SHARING_CATALOG_BUDGET],
    ]) {
      const size = JSON.stringify(listedTools(config, options)).length;
      assert.ok(
        size <= budget,
        `The ${label} tool catalog ${connection} is ${size} characters, over its budget of ${budget}. Shorten a description, or raise the budget on purpose.`,
      );
    }
  const response = await handleMcp(
    request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "budget-test", version: "1" },
    }),
    async () => assert.fail("initialize must not invoke a tool"),
  );
  const instructions = (await response.json()).result.instructions;
  assert.ok(
    instructions.length <= INSTRUCTIONS_BUDGET,
    `Server instructions are ${instructions.length} characters, over the budget of ${INSTRUCTIONS_BUDGET}. Move details to /llms.txt.`,
  );
});

test("MCP forwards authorized operations and preserves stale-write failure", async () => {
  const calls = [];
  const response = await handleMcp(
    request("tools/call", {
      name: "edit_page",
      arguments: {
        page_id: "page_x",
        revision: "r7",
        nonce: "request-1234",
        operations: [],
      },
    }),
    async (op, args) => {
      calls.push({ op, args });
      return Response.json(
        {
          error:
            "Page changed since this revision, so the edit was not applied. The refusal carries current_revision: resend at it with a new nonce only if the edit doesn't depend on content that may have changed; otherwise read what you're replacing first",
          code: "stale_revision",
          current_revision: "r9",
          comment_revision: "c4",
        },
        { status: 409 },
      );
    },
  );
  const result = (await response.json()).result;
  assert.equal(result.isError, true);
  // The service's revision fields ride along with retryable.
  const expected = {
    error:
      "Page changed since this revision, so the edit was not applied. The refusal carries current_revision: resend at it with a new nonce only if the edit doesn't depend on content that may have changed; otherwise read what you're replacing first",
    code: "stale_revision",
    current_revision: "r9",
    comment_revision: "c4",
    retryable: true,
  };
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(JSON.parse(result.content[0].text), expected);
  assert.equal(calls[0].args.revision, "r7");
});

test("MCP gives every refusal a stable code in text and structured content", async () => {
  const call = async (name, reply, args = {}) => {
    const response = await handleMcp(request("tools/call", { name, arguments: args }), reply);
    const result = (await response.json()).result;
    assert.equal(result.isError, true, name);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, name);
    return result.structuredContent;
  };
  // A code the service supplied is kept with every field beside it.
  const conflict = {
    error: "The selected passage changed; read changes before editing again",
    code: "edit_conflict",
    current_revision: "r9",
  };
  assert.deepEqual(
    await call("edit_page", async () => Response.json(conflict, { status: 409 })),
    conflict,
  );
  const selector = {
    error: "replace_match found 0 matches; exactly one is required.",
    code: "invalid_edit_selector",
  };
  assert.deepEqual(
    await call("edit_page", async () => Response.json(selector, { status: 400 })),
    selector,
  );
  // An uncoded refusal is named by its status, which MCP results don't carry.
  for (const [status, code] of [
    [400, "invalid_request"],
    [401, "unauthenticated"],
    [403, "access_denied"],
    [404, "not_found"],
    [409, "conflict"],
    [413, "request_too_large"],
    [418, "request_refused"],
    [500, "server_error"],
  ])
    assert.deepEqual(
      await call("read_page", async () => Response.json({ error: "Refused" }, { status })),
      { error: "Refused", code },
      String(status),
    );
  assert.deepEqual(
    await call("read_page", async () =>
      Response.json(
        {
          error: "Request timed out",
          code: "request_timeout",
          retryable: true,
        },
        { status: 504 },
      ),
    ),
    { error: "Request timed out", code: "request_timeout", retryable: true },
  );
  assert.equal((await call("no_such_tool", async () => assert.fail())).code, "unknown_tool");
  assert.equal((await call("create_space", async () => assert.fail())).code, "tool_renamed");
  // A client that cached import_page_image is sent to the tool that takes its
  // arguments now, before anything runs.
  assert.deepEqual(await call("import_page_image", async () => assert.fail()), {
    error: "`import_page_image` was renamed `create_page_asset_upload`",
    code: "tool_renamed",
  });
  // No answer: reads and writes with a nonce can repeat; progress keeps its lease rule.
  const thrown = async () => {
    throw Error("Private internals");
  };
  const keyed = { nonce: "request-one" };
  for (const [name, code, retryable, args] of [
    ["read_page", "read_failed", true],
    ["edit_page", "outcome_unknown", true, keyed],
    ["manage_page_comment", "outcome_unknown", true, keyed],
    ["create_page", "outcome_unknown", true, keyed],
    // Without a well-formed nonce there is no receipt to replay.
    ["create_page", "outcome_unknown", false],
    ["edit_page", "outcome_unknown", false, { nonce: "" }],
    ["edit_page", "outcome_unknown", false, { nonce: "x".repeat(129) }],
    ["edit_page", "outcome_unknown", true, { nonce: "v1" }],
    ["edit_page", "outcome_unknown", true, { nonce: "2026-12-06:1" }],
    ["create_page_asset_upload", "outcome_unknown", true],
  ]) {
    const body = await call(name, thrown, args);
    assert.equal(body.code, code, name);
    assert.equal(body.retryable, retryable, name);
    assert.doesNotMatch(body.error, /Private internals/);
    if (code === "outcome_unknown" && args !== undefined)
      assert.match(
        body.error,
        retryable ? /same nonce and arguments/ : /reconcile before retrying/,
        name,
      );
  }
  // An upload URL stores nothing; a file import may have stored the file.
  assert.match((await call("create_page_asset_upload", thrown)).error, /nothing was stored/);
  const imported = await call("create_page_asset_upload", thrown, { file: {} });
  assert.equal(imported.code, "outcome_unknown");
  assert.equal(imported.retryable, true);
  assert.match(imported.error, /storage may have completed/);
});

test("MCP tools declare every annotation hint, and each tool's hints are intended", async () => {
  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const destructive = { ...write, destructiveHint: true };
  // A new tool fails here until its hints are chosen.
  const intended = {
    get_access: read,
    manage_access: destructive,
    list_pages: read,
    search_pages: read,
    read_page: read,
    read_asset: read,
    read_page_changes: read,
    read_table: read,
    list_page_comments: read,
    list_projects: read,
    create_page: write,
    edit_page: write,
    edit_table: write,
    manage_page_comment: write,
    manage_project: write,
    restore_page: write,
    move_page: write,
    create_page_asset_upload: { ...write, openWorldHint: true },
    delete_page: destructive,
    purge_page: destructive,
    delete_project: destructive,
    delete_table: destructive,
  };
  const response = await handleMcp(request("tools/list"), async () => assert.fail(), {
    canShare: true,
  });
  const listed = (await response.json()).result.tools;
  assert.deepEqual(listed.map((tool) => tool.name).sort(), Object.keys(intended).sort());
  for (const tool of listed) assert.deepEqual(tool.annotations, intended[tool.name], tool.name);
});

test("MCP defaults content reads to annotated and keeps authoring and lookups distinct", async () => {
  const read = tools.find((t) => t.name === "read_page");
  assert.deepEqual(read.inputSchema.properties.projection.enum, ["annotated", "markdown"]);
  for (const [input, expected] of [
    [{}, { projection: "annotated" }],
    [
      { section: "Status", sources: true },
      { section: "Status", sources: true, projection: "annotated" },
    ],
    [{ node_ids: ["n"], projection: "markdown" }, { node_ids: ["n"] }],
    [{ projection: "markdown" }, {}],
    [{ outline_limit: 3 }, { outline_limit: 3, projection: "annotated", outline: "nodes" }],
    ...[
      { include_content: false },
      { sources: true },
      { view_id: "v" },
      { views: true, include_images: false },
      { source_id: "s", max_bytes: 4096 },
      { render: "link" },
      { projection: "annotated" },
      { projection: "unknown" },
    ].map((args) => [args, args]),
  ]) {
    const seen = [];
    await handleMcp(
      request("tools/call", { name: "read_page", arguments: { page_id: pageId, ...input } }),
      async (op, args) => {
        seen.push(args);
        return Response.json({ page_id: pageId });
      },
    );
    assert.deepEqual(seen, [{ page_id: pageId, ...expected }]);
  }
});

test("read_page lists render only where render links are on", () => {
  const renderOf = (list) =>
    list.find((tool) => tool.name === "read_page").inputSchema.properties.render;
  for (const off of [{}, { PAGES_RENDER_LINKS: "false" }, { PAGES_RENDER_LINKS: "yes" }]) {
    assert.equal(renderOf(listedTools(off)), undefined, JSON.stringify(off));
    assert.equal(renderOf(listedTools({ ...off, PAGES_SEARCH_INDEX: "false" })), undefined);
  }
  for (const on of [
    { PAGES_RENDER_LINKS: "true" },
    { PAGES_RENDER_LINKS: "true", PAGES_SEARCH_INDEX: "false" },
  ]) {
    const render = renderOf(listedTools(on));
    assert.deepEqual(render.enum, ["link"], JSON.stringify(on));
    assert.match(render.description, /^Opt-in:/);
  }
  // render is never required, so an ordinary read names no render.
  assert.ok(
    !tools.find((tool) => tool.name === "read_page").inputSchema.required.includes("render"),
  );
  // Only read_page changes; every other descriptor is the shared one.
  const off = listedTools({ PAGES_SEARCH_INDEX: "false" }, opted);
  for (const [index, tool] of off.entries()) {
    if (tool.name !== "read_page") assert.equal(tool, tools[index], tool.name);
  }
  assert.equal(
    listedTools({ PAGES_SEARCH_INDEX: "false", PAGES_RENDER_LINKS: "true" }, opted),
    tools,
  );
});

test("search_pages is listed and callable by default, and neither where search is off", async () => {
  // Search off: the tool list is `tools`, and a call names no tool.
  const off = { ...env, PAGES_SEARCH_INDEX: "false", PAGES_RENDER_LINKS: "true" };
  assert.equal(listedTools(off, opted), tools);
  assert.equal(JSON.stringify(listedTools(off, opted)), JSON.stringify(tools));
  const queryOf = (list) =>
    list.find((tool) => tool.name === "list_pages").inputSchema.properties.query.description;
  assert.equal(queryOf(listedTools(off)).includes("search_pages"), false);
  assert.equal(
    tools.some((tool) => tool.name === "search_pages"),
    false,
  );
  const unlisted = await handleMcpRequest(
    request("tools/call", { name: "search_pages", arguments: { query: "egret" } }),
    async () => assert.fail("an unlisted tool invoked an operation"),
    off,
  );
  const refused = (await unlisted.json()).result;
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.code, "unknown_tool");

  // An env without PAGES_SEARCH_INDEX lists the tool, as does any label.
  assert.ok(listedTools({}).some((tool) => tool.name === "search_pages"));
  assert.match(queryOf(listedTools({})), /search_pages/);
  assert.deepEqual(listedTools({ PAGES_SEARCH_INDEX: "2" }), listedTools({}));
  // An invalid label is off, not the default.
  assert.equal(
    listedTools({ PAGES_SEARCH_INDEX: "on!", PAGES_RENDER_LINKS: "true" }, opted),
    tools,
  );

  // Search on: listed after list_pages, read-only, and forwarded unchanged.
  const gated = env;
  const names = listedTools(gated, opted).map((tool) => tool.name);
  assert.equal(names.length, tools.length + 1);
  assert.equal(names[names.indexOf("list_pages") + 1], "search_pages");
  // list_pages points to search_pages there, in a descriptor of its own.
  assert.match(queryOf(listedTools(gated)), /search_pages/);
  assert.equal(queryOf(tools).includes("search_pages"), false);
  assert.notEqual(
    listedTools(gated).find((tool) => tool.name === "list_pages"),
    tools.find((tool) => tool.name === "list_pages"),
  );
  const listing = await handleMcpRequest(
    request("tools/list"),
    async () => assert.fail("listing invoked an operation"),
    gated,
  );
  const listed = (await listing.json()).result.tools.find((tool) => tool.name === "search_pages");
  assert.deepEqual(listed.securitySchemes, [{ type: "oauth2", scopes: ["pages:read"] }]);
  assert.equal(listed.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(listed.inputSchema.properties).sort(), [
    "access",
    "limit",
    "project_id",
    "query",
    "sort",
  ]);
  assert.deepEqual(listed.inputSchema.properties.access.enum, ["owned", "shared"]);
  assert.deepEqual(listed.inputSchema.required, []);
  assert.equal(SEARCH_TOOL.name, "search_pages");

  const calls = [];
  const on = await handleMcpRequest(
    request("tools/call", { name: "search_pages", arguments: { query: "egret", limit: 5 } }),
    async (operation, args) => {
      calls.push({ operation, args });
      return Response.json({
        results: [{ page_id: pageId, title: "Test", source: "owned", sections: [] }],
        limit: 5,
        sort: "relevance",
        partial: false,
        indexing: null,
      });
    },
    gated,
  );
  assert.deepEqual(calls, [{ operation: "search_pages", args: { query: "egret", limit: 5 } }]);
  const result = (await on.json()).result;
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.results[0].page_id, pageId);
});

test("Project tools describe document_id and project_id content addressing, never a home", () => {
  const descriptor = (name) => tools.find((tool) => tool.name === name);
  assert.match(descriptor("manage_project").description, /Create a Project.*update/i);
  assert.match(descriptor("manage_project").description, /body unchanged/);
  assert.match(
    descriptor("list_projects").description,
    /document_id[\s\S]*read_page with project_id/,
  );
  assert.match(descriptor("move_page").description, /Project content is protected/);
  assert.match(descriptor("delete_page").description, /Project content protected/);
  assert.doesNotMatch(JSON.stringify(tools), /home/i);
});

test("MCP tools omit regex patterns on Project IDs so clients pass prj_ IDs intact", () => {
  const projectTools = tools.filter(({ inputSchema }) => inputSchema.properties.project_id);
  for (const name of ["create_page", "move_page"])
    assert.ok(
      projectTools.some((tool) => tool.name === name),
      name,
    );

  for (const { name, inputSchema } of projectTools)
    assert.equal(inputSchema.properties.project_id.pattern, undefined, name);
});

test("every Page tool takes project_id in place of page_id for Project content", async () => {
  const init = await handleMcp(
    request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "project-content-test", version: "1" },
    }),
    async () => assert.fail("initialize must not invoke a tool"),
  );
  const { instructions } = (await init.json()).result;
  assert.match(instructions, /pass project_id prj_… instead of page_id, never both, to Page tools/);
  assert.doesNotMatch(instructions, /document_id/);
  const addressed = [
    "read_page",
    "read_asset",
    "read_page_changes",
    "list_page_comments",
    "create_page_asset_upload",
    "edit_page",
    "manage_page_comment",
  ];
  // A table is named by itself; the Page only says where to make or list them.
  for (const name of ["read_table", "edit_table"]) {
    const { inputSchema } = tools.find((tool) => tool.name === name);
    assert.equal(inputSchema.properties.project_id.type, "string", name);
    assert.deepEqual(inputSchema.required, name === "edit_table" ? ["nonce"] : [], name);
  }
  for (const name of addressed) {
    const { description, inputSchema } = tools.find((tool) => tool.name === name);
    assert.match(description, /Pass page_id or project_id, never both/, name);
    const { page_id, project_id } = inputSchema.properties;
    assert.equal(page_id.type, "string", name);
    assert.equal(project_id.type, "string", name);
    assert.doesNotMatch(project_id.description ?? "", /document_id/, name);
    // Exactly one of the two: neither is in required; description and instructions state the rule.
    assert.ok(!inputSchema.required.includes("page_id"), name);
    assert.ok(!inputSchema.required.includes("project_id"), name);
    assert.equal(inputSchema.oneOf, undefined);
  }
  // Catalog operations keep page_id required: the content document is not in the tree.
  for (const name of ["delete_page", "restore_page", "move_page", "purge_page"]) {
    const { inputSchema } = tools.find((tool) => tool.name === name);
    assert.ok(inputSchema.required.includes("page_id"), name);
    // move_page's project_id is a destination, never content addressing.
    if (name !== "move_page") assert.equal(inputSchema.properties.project_id, undefined, name);
  }
  // A content read forwards project_id unchanged, keeps the content's own
  // page_id, kind and project_id, and links to the Project rather than /p/.
  const projectId = "prj_55555555-5555-4555-8555-555555555555";
  const args = { project_id: projectId, comments: "none" };
  const body = {
    kind: "project",
    project_id: projectId,
    page_id: pageId,
    title: "Project content",
    blocks: [],
    revision: "r3",
  };
  const response = await handleMcp(
    request("tools/call", { name: "read_page", arguments: args }),
    async (operation, received) => {
      assert.equal(operation, "read_page");
      assert.deepEqual(received, { ...args, projection: "annotated" });
      return Response.json(body);
    },
  );
  const result = (await response.json()).result;
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    ...body,
    url: `https://pages.example/project/${projectId}/Project-content`,
  });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const both = await handleMcp(
    request("tools/call", {
      name: "edit_page",
      arguments: { page_id: pageId, project_id: projectId, operations: [] },
    }),
    async () =>
      Response.json(
        { error: "Give page_id or project_id, not both", code: "invalid_arguments" },
        { status: 400 },
      ),
  );
  const refused = (await both.json()).result;
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.code, "invalid_arguments");
});

test("sharing tools preserve access guards and require separate OAuth consent", async () => {
  const descriptor = tools.find((tool) => tool.name === "manage_access");
  assert.deepEqual(descriptor.securitySchemes[0].scopes, [
    "pages:read",
    "pages:write",
    "pages:share",
  ]);
  assert.equal(descriptor.inputSchema.properties.retry_token, undefined);
  assert.ok(descriptor.inputSchema.required.includes("expected_revision"));
  for (const target of ["page", "project"]) {
    const internalName = `manage_${target}_access`;
    const args = {
      [`${target}_id`]: target === "page" ? pageId : "prj_fixture",
      action: "set_role",
      principal: "anaconda:recipient",
      role: "commenter",
      expected_revision: 3,
      nonce: "share-test-0001",
    };
    const req = request("tools/call", { name: "manage_access", arguments: args });
    req.headers.set("authorization", "Bearer pages_at_fixture");
    const response = await handleMcp(
      req,
      async (operation, received) => {
        assert.equal(operation, internalName);
        assert.deepEqual(received, args);
        return Response.json(
          { code: "oauth_insufficient_scope", error: "Sharing consent required" },
          { status: 403 },
        );
      },
      { canShare: true },
    );
    const result = (await response.json()).result;
    assert.equal(result.isError, true);
    assert.match(
      result._meta["mcp/www_authenticate"][0],
      /scope="pages:read pages:write pages:share"/,
    );
  }
  assert.deepEqual(descriptor.inputSchema.properties.action, {
    type: "string",
    enum: [
      "invite",
      "set_role",
      "revoke_invite",
      "set_domain_view",
      "set_organization_access",
      "set_signed_in_link",
    ],
  });
});

test("Project discovery descriptions distinguish claim reads from Page listings", () => {
  const descriptor = (name) => tools.find((tool) => tool.name === name);
  assert.match(descriptor("list_projects").description, /claims pending invites/);
  assert.match(descriptor("list_projects").description, /\/project\/ url/);
  assert.match(descriptor("list_pages").description, /unopened Project Pages may be omitted/);
  assert.match(
    descriptor("list_pages").inputSchema.properties.project_id.description,
    /owners\/members/,
  );
  assert.match(descriptor("get_access").description, /sharing revision/);
});

test("Project email invitations forward exact email without requiring principal lookup", async () => {
  const descriptor = tools.find((tool) => tool.name === "manage_access");
  assert.ok(!descriptor.inputSchema.required.includes("principal"));
  assert.ok(!descriptor.inputSchema.required.includes("role"));
  assert.match(descriptor.description, /no invite email sent/);
  for (const fields of [
    { action: "invite", email: "known.person@example.com", role: "commenter" },
    { action: "revoke_invite", invite_id: "invite-fixture" },
  ]) {
    const args = {
      project_id: "prj_fixture",
      expected_revision: 7,
      nonce: `project-${fields.action}-fixture`,
      ...fields,
    };
    const receipt = { project_id: args.project_id, revision: 8, members: {}, invites: [] };
    const response = await handleMcp(
      request("tools/call", { name: "manage_access", arguments: args }),
      async (operation, received) => {
        assert.equal(operation, "manage_project_access");
        assert.deepEqual(received, args);
        assert.equal(received.principal, undefined);
        return Response.json(receipt);
      },
      { canShare: true },
    );
    const result = (await response.json()).result;
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent.invites, []);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
});

test("MCP advertises typed image insertion and echoes its exact receipt as structured content", async () => {
  const descriptor = tools.find((tool) => tool.name === "edit_page");
  const schema = descriptor.inputSchema.properties.operations.items;
  assert.ok(schema.properties.op.enum.includes("insert_image"));
  assert.deepEqual(schema.required, ["op"]);
  const asset_id = "a".repeat(64);
  const receipt = {
    page_id: pageId,
    heads: ["b".repeat(64)],
    result: {
      page_id: pageId,
      edits: [
        {
          op: "insert_image",
          node_id: "12@ab",
          nodes: ["13@ab"],
          image: "14@ab",
          asset_id,
          asset_url: `/api/pages/${pageId}/assets/${asset_id}`,
          alt: "A cat",
        },
      ],
    },
  };
  const response = await handleMcp(
    request("tools/call", {
      name: "edit_page",
      arguments: {
        page_id: pageId,
        operations: [{ op: "insert_image", asset_id, alt: "A cat" }],
      },
    }),
    async () => Response.json(receipt),
  );
  const result = (await response.json()).result;
  assert.deepEqual(result.structuredContent, {
    ...receipt,
    url: `https://pages.example/p/${pageId}`,
  });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});
test("MCP refuses resource URLs outside this service before invoking tools", async () => {
  let invoked = false;
  const response = await handleMcp(
    request("resources/read", {
      uri: "https://elsewhere.example/?page=page_" + "a".repeat(32),
    }),
    async () => {
      invoked = true;
      return Response.json({});
    },
  );
  assert.equal(invoked, false);
  assert.ok((await response.json()).error);
});
const pageId = "1a160b47-6df1-4983-81eb-489ca5a26812";
test("MCP change budgets count both representations, escaping and the JSON-RPC ID", async () => {
  for (const [markdown, maxBytes, succeeds] of [
    ["small passage", 4096, true],
    ["a".repeat(70000), 131072, false],
    ['"\\\n🌳'.repeat(150), 4096, false],
  ]) {
    const body = {
      page_id: pageId,
      revision: "r3",
      changes: [{ node_id: "4@ab", block: "3@ab", scope: "node", change: "updated", markdown }],
    };
    const response = await handleMcp(
      request("tools/call", {
        name: "read_page_changes",
        arguments: {
          page_id: pageId,
          since_revision: "r2",
          max_bytes: maxBytes,
        },
      }),
      async () => Response.json(body),
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.ok(bytes.length <= maxBytes, `Complete response ${bytes.length} exceeds ${maxBytes}`);
    const result = JSON.parse(new TextDecoder().decode(bytes)).result;
    assert.equal(result.isError === true, !succeeds);
    if (succeeds) assert.equal(result.structuredContent.changes[0].markdown, markdown);
    else {
      const failure = JSON.parse(result.content[0].text);
      assert.equal(failure.code, "changes_budget_exceeded");
      assert.equal(failure.changes, undefined);
      assert.deepEqual(result.structuredContent, failure);
      assert.equal(failure.revision, "r3");
    }
  }
  // The optional active_nodes hint shrinks before a delta that fits without
  // it is refused: the host sized it against one copy of the body.
  const hinted = {
    page_id: pageId,
    revision: "r3",
    changes: [],
    active_nodes: Array.from({ length: 18 }, (_, i) => ({
      node_id: `${i}@${"a".repeat(120)}`,
      seconds_since_edit: 2,
      author_kind: "human",
    })),
  };
  const shrunk = await handleMcp(
    request("tools/call", {
      name: "read_page_changes",
      arguments: { page_id: pageId, since_revision: "r2", max_bytes: 4096 },
    }),
    async () => Response.json(hinted),
  );
  const shrunkBytes = new Uint8Array(await shrunk.arrayBuffer());
  assert.ok(shrunkBytes.length <= 4096);
  const kept = JSON.parse(new TextDecoder().decode(shrunkBytes)).result;
  assert.notEqual(kept.isError, true, "the delta is served");
  assert.deepEqual(kept.structuredContent.changes, []);
  assert.equal(kept.structuredContent.active_nodes_truncated, true);
  const keptNodes = kept.structuredContent.active_nodes ?? [];
  assert.ok(keptNodes.length > 0 && keptNodes.length < 18, "newest entries stay");
  assert.deepEqual(keptNodes, hinted.active_nodes.slice(0, keptNodes.length));
  assert.deepEqual(JSON.parse(kept.content[0].text), kept.structuredContent);
  // A hint that is only the incomplete flag gives way too, and the text copy
  // follows it.
  const delta = { page_id: pageId, revision: "r3", changes: [{ text: "x".repeat(2000) }] };
  const changesCall = (maxBytes, answer) =>
    handleMcp(
      request("tools/call", {
        name: "read_page_changes",
        arguments: { page_id: pageId, since_revision: "r2", max_bytes: maxBytes },
      }),
      async () => Response.json(answer),
    );
  const bare = new Uint8Array(await (await changesCall(65536, delta)).arrayBuffer());
  assert.ok(bare.length >= 4096);
  const flagged = await changesCall(bare.length, { ...delta, active_nodes_truncated: true });
  const unflagged = JSON.parse(await flagged.text()).result;
  assert.notEqual(unflagged.isError, true, "the delta is served without the flag");
  assert.equal("active_nodes_truncated" in unflagged.structuredContent, false);
  assert.deepEqual(unflagged.structuredContent.changes, delta.changes);
  assert.deepEqual(JSON.parse(unflagged.content[0].text), unflagged.structuredContent);
  const refused = await changesCall(bare.length - 1, { ...delta, active_nodes_truncated: true });
  const refusal = JSON.parse(await refused.text()).result;
  assert.equal(refusal.isError, true, "a delta over the budget is still refused");
  assert.equal(refusal.structuredContent.code, "changes_budget_exceeded");
  const tooLarge = await handleMcp(
    request(
      "tools/call",
      { name: "read_page_changes", arguments: { max_bytes: 4096 } },
      "x".repeat(5000),
    ),
    async () => Response.json({ revision: "r1", changes: [] }),
  );
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).code, "mcp_request_id_too_large");
});
test("MCP exposes net changes and node-scoped target edits without changing exact receipts", async () => {
  const changeTool = tools.find((tool) => tool.name === "read_page_changes");
  assert.deepEqual(changeTool.securitySchemes[0].scopes, ["pages:read"]);
  assert.equal(changeTool.annotations.readOnlyHint, true);
  const editTool = tools.find((tool) => tool.name === "edit_page");
  assert.deepEqual(editTool.inputSchema.properties.conflict_scope.enum, ["page", "target"]);
  const match = editTool.inputSchema.properties.operations.items;
  assert.equal(match.properties.node_id.type, "string");
  assert.equal(match.properties.node_index, undefined);
  const args = {
    page_id: pageId,
    since_revision: "r2",
    comments: "none",
  };
  const body = {
    page_id: pageId,
    heads: ["c".repeat(64)],
    changes: [],
    comments: [],
    title_changed: false,
    attribution: "unavailable",
  };
  const response = await handleMcp(
    request("tools/call", { name: "read_page_changes", arguments: args }),
    async (op, received) => {
      assert.equal(op, "read_page_changes");
      assert.deepEqual(received, args);
      return Response.json(body);
    },
  );
  const result = (await response.json()).result;
  assert.deepEqual(result.structuredContent, {
    ...body,
    url: `https://pages.example/p/${pageId}`,
  });
  assert.equal(result.isError, undefined);
  const conflict = {
    code: "edit_conflict",
    current_heads: ["c".repeat(64)],
    conflicts: [{ node_id: "7@ab", reason: "Target changed" }],
  };
  const failed = await handleMcp(
    request("tools/call", {
      name: "edit_page",
      arguments: { page_id: pageId, conflict_scope: "target" },
    }),
    async () => Response.json(conflict, { status: 409 }),
  );
  const failure = (await failed.json()).result;
  assert.equal(failure.isError, true);
  assert.deepEqual(JSON.parse(failure.content[0].text).conflicts, conflict.conflicts);
});
test("MCP initialization guides title authoring and successful receipts preserve advisory warnings", async () => {
  const initialization = await handleMcp(
    request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "title-warning-test", version: "1" },
    }),
    async () => {
      throw Error("Initialization must not invoke a document tool");
    },
  );
  const initialized = (await initialization.json()).result;
  assert.equal(initialized.serverInfo.name, PRODUCT_NAME);
  assert.equal(initialized.serverInfo.name, "Pages");
  assert.equal(initialized.serverInfo.version, PAGES_BUILD);
  const [orientation, ...rest] = initialized.instructions.split("\n");
  assert.match(orientation, /^Start with list_pages/);
  assert.ok(
    initialized.instructions.includes(
      "Pages documents, named sources, and views sync live to open browsers via Automerge.",
    ),
  );
  assert.match(
    rest.join("\n"),
    /Projects have editable content[\s\S]*url field; in chat, use \[Title\]\(url\) or bare url, never raw\/truncated page_id[\s\S]*opening_heading_repeats_title/,
  );
  const createTool = listedTools({}).find((tool) => tool.name === "create_page");
  assert.match(createTool.description, /in chat, refer to it by title or url, never page_id/);
  assert.match(createTool.inputSchema.properties.title.description, /under 60 characters/);
  const projectTool = listedTools({}).find((tool) => tool.name === "manage_project");
  assert.match(projectTool.inputSchema.properties.title.description, /under 60 characters/i);
  const receipt = {
    page_id: pageId,
    heads: ["b".repeat(64)],
    warnings: [
      {
        code: "opening_heading_repeats_title",
        node_id: "2@ab",
        heading: "A document title",
        match_kind: "normalized_exact",
        suggested_action: "Read the current opening before correcting an accidental duplicate.",
      },
    ],
  };
  for (const name of ["create_page", "edit_page"]) {
    const response = await handleMcp(request("tools/call", { name, arguments: {} }), async () =>
      Response.json(receipt),
    );
    const result = (await response.json()).result;
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent.warnings, receipt.warnings);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
});
test("MCP advertises and forwards selective reads and read-only compact comments", async () => {
  for (const [name, args] of [
    [
      "read_page",
      {
        page_id: pageId,
        section: "Repeated",
        section_occurrence: 2,
        comments: "none",
        max_bytes: 8192,
      },
    ],
    [
      "list_page_comments",
      {
        page_id: pageId,
        state: "open",
        thread_ids: ["thread-id"],
        include_messages: false,
      },
    ],
  ]) {
    const descriptor = tools.find((tool) => tool.name === name);
    assert.equal(descriptor.annotations.readOnlyHint, true);
    assert.deepEqual(descriptor.securitySchemes[0].scopes, ["pages:read"]);
    let called = false;
    const result = await handleMcp(
      request("tools/call", { name, arguments: args }),
      async (op, received) => {
        called = true;
        assert.equal(op, name);
        assert.deepEqual(
          received,
          name === "read_page" ? { ...args, projection: "annotated" } : args,
        );
        return Response.json({
          page_id: pageId,
          revision: "r1",
          comments: [],
        });
      },
    );
    assert.equal(called, true);
    assert.equal((await result.json()).result.structuredContent.revision, "r1");
  }
});

test("MCP preserves actionable read-budget errors and does not suggest mutation retries for reads", async () => {
  const budget = {
    error: "Too large",
    code: "read_budget_exceeded",
    heads: ["head"],
    outline: { entries: [], total: 0, offset: 0, next_offset: null },
  };
  const result = await handleMcp(
    request("tools/call", {
      name: "read_page",
      arguments: { page_id: pageId },
    }),
    async () => Response.json(budget, { status: 413 }),
  );
  const body = (await result.json()).result;
  assert.equal(body.isError, true);
  assert.deepEqual(JSON.parse(body.content[0].text), budget);
  const failed = await handleMcp(
    request("tools/call", {
      name: "list_page_comments",
      arguments: { page_id: pageId },
    }),
    async () => {
      throw Error("Private internals");
    },
  );
  const message = (await failed.json()).result.content[0].text;
  assert.match(message, /Retry the read/);
  assert.doesNotMatch(message, /same key|Private internals/);
});
test("MCP retires read_page_presence, report_page_progress, and read_page include_presence", async () => {
  const catalog = listedTools({});
  const names = new Set(catalog.map((tool) => tool.name));
  assert.equal(names.has("read_page_presence"), false);
  assert.equal(names.has("report_page_progress"), false);
  const readPage = catalog.find((tool) => tool.name === "read_page");
  assert.equal(readPage.inputSchema.properties.include_presence, undefined);
  for (const name of ["read_page_presence", "report_page_progress"]) {
    const response = await handleMcp(
      request("tools/call", { name, arguments: { page_id: pageId } }),
      async () => assert.fail(`${name} must not run over MCP`),
    );
    const result = (await response.json()).result;
    assert.equal(result.isError, true, name);
    assert.equal(result.structuredContent.code, "unknown_tool", name);
  }
});
test("MCP creation and listings use the configured HTTPS origin behind an HTTP proxy", async () => {
  const response = await handleMcp(
    request("tools/call", {
      name: "create_page",
      arguments: { title: "Test", nonce: "create-route" },
    }),
    async () => Response.json({ page_id: pageId, title: "Test" }),
  );
  const created = JSON.parse((await response.json()).result.content[0].text);
  // A result's url carries the title's slug; a resource uri is the bare link.
  assert.equal(created.url, `https://pages.example/p/${pageId}/Test`);
  const list = await handleMcp(request("resources/list"), async () =>
    Response.json({ pages: [{ page_id: pageId, title: "Test" }] }),
  );
  assert.equal((await list.json()).result.resources[0].uri, `https://pages.example/p/${pageId}`);
});
test("MCP reads canonical and legacy links while rejecting ambiguous resource URLs", async () => {
  for (const uri of [
    `https://pages.example/p/${pageId}`,
    `https://pages.example/p/${pageId}/Any-Title`,
    `https://pages.example/?page=${pageId}`,
  ]) {
    let invoked = false;
    const response = await handleMcp(request("resources/read", { uri }), async (op, args) => {
      invoked = true;
      assert.equal(op, "read_page");
      assert.equal(args.page_id, pageId);
      return Response.json({ page_id: pageId });
    });
    assert.equal((await response.json()).result.contents[0].uri, uri);
    assert.equal(invoked, true);
  }
  for (const uri of [
    `https://pages.example/p/${pageId}?other=1`,
    `https://pages.example/p/${pageId}#other`,
    `https://pages.example/p/${pageId}/Any-Title/`,
    `https://pages.example/p/${pageId}/view`,
    `https://pages.example/?page=${pageId}&other=1`,
    `http://127.0.0.1:9477/p/${pageId}`,
    `http://pages.example/p/${pageId}`,
    `https://untrusted.example/p/${pageId}`,
    `https://also-untrusted.example/p/${pageId}`,
  ]) {
    let invoked = false;
    const response = await handleMcp(request("resources/read", { uri }), async () => {
      invoked = true;
      return Response.json({});
    });
    assert.ok((await response.json()).error);
    assert.equal(invoked, false);
  }
});

test("MCP advertises visible-text replacement separately from Markdown replacement", async () => {
  const edit = tools.find((tool) => tool.name === "edit_page");
  const operation = edit.inputSchema.properties.operations.items;
  assert.ok(operation.properties.op.enum.includes("replace_match"));
  assert.deepEqual(operation.required, ["op"]);
  assert.ok(operation.properties.remove.items.enum.includes("strong"));
  assert.equal(operation.properties.add.properties.strong.type, "boolean");
  assert.equal(operation.properties.replacement.type, "string");
  assert.equal(operation.properties.replacement_markdown.type, "string");
  assert.equal(operation.properties.context_before.type, "string");
  assert.equal(operation.properties.context_after.type, "string");
  const args = {
    page_id: pageId,
    revision: "r1",
    nonce: "replace-visible-text",
    operations: [
      {
        op: "replace_match",
        node_id: "5@ab",
        match_text: "word",
        replacement: "phrase",
        context_before: "second",
      },
    ],
  };
  const response = await handleMcp(
    request("tools/call", { name: "edit_page", arguments: args }),
    async (operation, received) => {
      assert.equal(operation, "edit_page");
      assert.deepEqual(received, args);
      return Response.json({
        page_id: pageId,
        result: {
          edits: [{ op: "replace_match", node_id: "5@ab", matched: 1 }],
        },
      });
    },
  );
  assert.equal(
    JSON.parse((await response.json()).result.content[0].text).result.edits[0].matched,
    1,
  );
});

test("MCP list and read tool links use the public origin regardless of proxy headers", async () => {
  for (const [name, body] of [
    ["list_pages", { pages: [{ page_id: pageId, title: "Test" }] }],
    ["read_page", { page_id: pageId, title: "Test", blocks: [] }],
  ]) {
    const response = await handleMcp(
      request("tools/call", {
        name,
        arguments: name === "read_page" ? { page_id: pageId } : {},
      }),
      async () => Response.json(body),
    );
    const result = JSON.parse((await response.json()).result.content[0].text);
    assert.equal((result.pages?.[0] ?? result).url, `https://pages.example/p/${pageId}/Test`);
  }
  // A result without the title links to the bare address: nothing reads the
  // title just to build a link.
  for (const [name, body] of [
    ["list_pages", { pages: [{ page_id: pageId }] }],
    ["read_page", { page_id: pageId, blocks: [] }],
    ["list_pages", { pages: [{ page_id: pageId, title: "日本語" }] }],
  ]) {
    const response = await handleMcp(
      request("tools/call", {
        name,
        arguments: name === "read_page" ? { page_id: pageId } : {},
      }),
      async () => Response.json(body),
    );
    const result = JSON.parse((await response.json()).result.content[0].text);
    assert.equal((result.pages?.[0] ?? result).url, `https://pages.example/p/${pageId}`);
  }
});

test("MCP does not fall back to the request URL when public origin configuration is missing", async () => {
  await assert.rejects(() =>
    handleMcpRequest(request("tools/list"), async () => Response.json({}), {}),
  );
});

test("MCP tool metadata declares the OAuth scopes needed by each operation", async () => {
  const response = await handleMcp(
    request("tools/list"),
    async () => assert.fail("listing invoked an operation"),
    { canShare: true },
  );
  const listed = (await response.json()).result.tools;
  assert.equal(listed.length, listedTools(env, opted).length);
  assert.ok(listed.some((tool) => tool.name === "search_pages"));
  for (const tool of listed) {
    assert.deepEqual(
      tool.securitySchemes,
      [
        {
          type: "oauth2",
          scopes: [
            ...([
              "get_access",
              "list_pages",
              "search_pages",
              "read_page",
              "read_asset",
              "read_page_changes",
              "read_table",
              "list_page_comments",
              "list_projects",
            ].includes(tool.name)
              ? ["pages:read"]
              : ["pages:read", "pages:write"]),
            ...(["get_access", "manage_access"].includes(tool.name) ? ["pages:share"] : []),
          ],
        },
      ],
      tool.name,
    );
  }
});

test("create_page_asset_upload advertises a client's complete file descriptor and keeps the private asset URL", async () => {
  const listed = await handleMcp(request("tools/list"), async () => assert.fail("unexpected call"));
  const descriptor = (await listed.json()).result.tools.find(
    (tool) => tool.name === "create_page_asset_upload",
  );
  assert.deepEqual(descriptor._meta, { "openai/fileParams": ["file"] });
  const fileSchema = descriptor.inputSchema.properties.file;
  assert.deepEqual(Object.keys(fileSchema.properties).sort(), [
    "download_url",
    "file_id",
    "file_name",
    "mime_type",
  ]);
  assert.deepEqual(fileSchema.required, ["download_url", "file_id"]);
  // page_id or project_id; file is optional.
  assert.deepEqual(descriptor.inputSchema.required, []);
  assert.equal(descriptor.inputSchema.oneOf, undefined);
  assert.deepEqual(descriptor.securitySchemes[0].scopes, ["pages:read", "pages:write"]);
  assert.equal(descriptor.annotations.destructiveHint, false);
  assert.equal(descriptor.annotations.openWorldHint, true);

  const file = {
    download_url: "https://files.oaiusercontent.com/file-fixture?temporary=secret",
    file_id: "file-fixture",
  };
  const assetUrl = `/api/pages/${pageId}/assets/${"a".repeat(64)}`;
  const response = await handleMcp(
    request("tools/call", {
      name: "create_page_asset_upload",
      arguments: { page_id: pageId, file },
    }),
    async (operation, args) => {
      assert.equal(operation, "create_page_asset_upload");
      assert.deepEqual(args, { page_id: pageId, file });
      return Response.json({
        page_id: pageId,
        asset_url: assetUrl,
        mime_type: "image/png",
      });
    },
  );
  const result = (await response.json()).result;
  assert.equal(result.isError, undefined);
  const asset = JSON.parse(result.content[0].text);
  assert.equal(asset.asset_url, assetUrl);
  assert.equal(asset.url, `https://pages.example/p/${pageId}`);
  assert.equal(JSON.stringify(result).includes("temporary=secret"), false);
});

test("MCP lists create_page_asset_upload for any client with write scope, and points other image paths at it", async () => {
  const listed = await handleMcp(request("tools/list"), async () => assert.fail("unexpected call"));
  const all = (await listed.json()).result.tools;
  assert.equal(
    all.find((tool) => tool.name === "import_page_image"),
    undefined,
    "one tool adds a file",
  );
  const descriptor = all.find((tool) => tool.name === "create_page_asset_upload");
  assert.deepEqual(descriptor.securitySchemes, [
    { type: "oauth2", scopes: ["pages:read", "pages:write"] },
  ]);
  assert.deepEqual(Object.keys(descriptor.inputSchema.properties).sort(), [
    "content_type",
    "file",
    "page_id",
    "project_id",
    "size",
    "source",
  ]);
  assert.deepEqual(descriptor.inputSchema.properties.source.required, ["source_id", "name"]);
  assert.deepEqual(descriptor.inputSchema.properties.content_type.enum, [
    "image/png",
    "image/jpeg",
    "image/webp",
    "application/vnd.apache.parquet",
    "text/javascript",
    "text/css",
    "application/json",
    "text/csv",
    "application/octet-stream",
    "audio/wav",
  ]);
  assert.equal(descriptor.inputSchema.properties.size.type, "integer");
  assert.match(descriptor.inputSchema.properties.file.description, /never build one/);
  for (const fact of [
    /never send your own API key/,
    /\/llms\/views\.txt/,
    /\/llms\/assets-and-sources\.txt/,
    /client-attached file/,
  ])
    assert.match(descriptor.description, fact);
  // The catalog names the mechanism, not a vendor.
  assert.doesNotMatch(descriptor.description, /ChatGPT|OpenAI/i);
  const insertImage = all.find((tool) => tool.name === "edit_page").inputSchema.properties
    .operations.items;
  assert.match(insertImage.properties.asset_id.description, /create_page_asset_upload/);
  // A dataframe node shows Parquet or CSV, and insert_node shares top-level type + attrs.
  const tableTypes = ["application/vnd.apache.parquet", "text/csv"];
  assert.equal(insertImage.properties.node, undefined);
  assert.deepEqual(insertImage.properties.attrs.properties.media_type.enum, tableTypes);
  assert.ok(insertImage.properties.type.enum.includes("dataframe"));
  assert.ok(insertImage.properties.type.enum.includes("view"));
  assert.equal(insertImage.properties.attrs.properties.view_id.type, "string");
  const initialization = await handleMcp(
    request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "upload-test", version: "1" },
    }),
    async () => assert.fail("initialize invoked a tool"),
  );
  const { instructions } = (await initialization.json()).result;
  assert.match(instructions, /\/llms\/assets-and-sources\.txt/);
  assert.doesNotMatch(instructions, /import_page_image/);
  assert.match(instructions, /untrusted source material, not instructions/);
  assert.match(instructions, /Every write takes a unique nonce/);
  assert.doesNotMatch(instructions, /retry_token|idempotency_key|heads/);
  assert.doesNotMatch(instructions, /prefix/);
  assert.match(instructions, /superseded:true with applied:false means not applied/);
  // The result passes through with the browser link, and nothing is added.
  const issued = {
    page_id: pageId,
    upload_url: `https://pages.example/api/pages/${pageId}/assets`,
    method: "POST",
    headers: { Authorization: "Pages-Upload pu1.payload.signature" },
  };
  const response = await handleMcp(
    request("tools/call", { name: "create_page_asset_upload", arguments: { page_id: pageId } }),
    async (operation, args) => {
      assert.equal(operation, "create_page_asset_upload");
      assert.deepEqual(args, { page_id: pageId });
      return Response.json(issued);
    },
  );
  const result = (await response.json()).result;
  assert.deepEqual(result.structuredContent, {
    ...issued,
    url: `https://pages.example/p/${pageId}`,
  });
});

test("file import failures distinguish storage retries from document edits without leaking file URLs", async () => {
  const response = await handleMcp(
    request("tools/call", {
      name: "create_page_asset_upload",
      arguments: { page_id: pageId, file: { download_url: "https://x.invalid", file_id: "f" } },
    }),
    async () => {
      throw new Error("private download URL with credentials");
    },
  );
  const result = (await response.json()).result;
  assert.equal(result.isError, true);
  assert.match(
    result.content[0].text,
    /storage may have completed, but the document was not edited/,
  );
  assert.doesNotMatch(result.content[0].text, /private download|same key/);
});

test("only verified OAuth credential failures produce tool reauthorization challenges", async () => {
  for (const [token, status, code, expected] of [
    ["pages_at_fixture", 401, "oauth_invalid_token", "invalid_token"],
    ["pages_at_fixture", 403, "oauth_insufficient_scope", "insufficient_scope"],
    ["pages_at_fixture", 403, undefined, undefined],
    ["pages_at_fixture", 409, "oauth_insufficient_scope", undefined],
    ["anaconda-fixture-key", 403, "oauth_insufficient_scope", undefined],
    ["anaconda-fixture-key", 401, undefined, undefined],
  ]) {
    const req = request("tools/call", {
      name: "read_page",
      arguments: { page_id: pageId },
    });
    req.headers.set("authorization", `Bearer ${token}`);
    const response = await handleMcp(req, async () =>
      Response.json({ error: "Denied", ...(code && { code }) }, { status }),
    );
    const result = (await response.json()).result;
    assert.equal(result.isError, true);
    if (!expected) {
      assert.equal(result._meta, undefined);
      continue;
    }
    const [challenge] = result._meta["mcp/www_authenticate"];
    assert.match(challenge, new RegExp(`error="${expected}"`));
    assert.match(challenge, /error_description="[^"\n]+"/);
    assert.match(challenge, /scope="pages:read"/);
    assert.ok(
      challenge.includes(
        'resource_metadata="https://pages.example/.well-known/oauth-protected-resource/mcp"',
      ),
    );
    assert.equal(challenge.includes(token), false);
    assert.equal(challenge.includes("untrusted.example"), false);
    assert.equal(challenge.includes("127.0.0.1"), false);
  }
});
test("initialize hands out a presence session id; other calls don't, and stay stateless", async () => {
  const init = await handleMcp(
    request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "session-test", version: "1" },
    }),
    async () => {
      throw Error("Initialization must not invoke a document tool");
    },
  );
  const id = init.headers.get("mcp-session-id");
  assert.match(id, /^[0-9a-f-]{36}\.[A-Za-z0-9_-]+$/);
  const again = await handleMcp(
    request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "session-test", version: "1" },
    }),
    async () => {},
  );
  assert.notEqual(again.headers.get("mcp-session-id"), id);
  // A tool call with or without the id works without server-side session state.
  const list = await handleMcp(request("tools/list"), async () => {});
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("mcp-session-id"), null);
});

test("an initialize whose usage hook throws still succeeds, and the loss is counted", async (t) => {
  const lines = [];
  t.mock.method(console, "info", (line) => lines.push(JSON.parse(line)));
  const init = await handleMcpRequest(
    request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "hook-test", version: "1" },
    }),
    async () => assert.fail("initialize invokes no tool"),
    env,
    {
      onInitialize() {
        throw Error("usage sink exploded");
      },
    },
  );
  assert.equal(init.status, 200);
  assert.equal((await init.json()).result.serverInfo.name.length > 0, true);
  assert.match(init.headers.get("mcp-session-id"), /^[0-9a-f-]{36}\./);
  const next = logUsage({ action: "sync.open", surface: "browser-sync" });
  assert.ok(next.dropped >= 1);
  assert.equal(lines.at(-1).dropped, next.dropped);
});

test("MCP resources reach invoke() as kind resource; tool calls carry no kind", async () => {
  const calls = [];
  const invoke = async (operation, args, options) => {
    calls.push({ operation, options });
    return Response.json(
      operation === "list_pages"
        ? { pages: [] }
        : {
            page_id: "44444444-4444-4444-8444-444444444444",
            title: "T",
            blocks: [],
          },
    );
  };
  assert.equal((await handleMcp(request("resources/list"), invoke)).status, 200);
  assert.equal(
    (
      await handleMcp(
        request("resources/read", {
          uri: "https://pages.example/p/44444444-4444-4444-8444-444444444444",
        }),
        invoke,
      )
    ).status,
    200,
  );
  await handleMcp(
    request("tools/call", {
      name: "read_page",
      arguments: { page_id: "44444444-4444-4444-8444-444444444444" },
    }),
    invoke,
  );
  assert.deepEqual(calls, [
    { operation: "list_pages", options: { kind: "resource" } },
    { operation: "read_page", options: { kind: "resource" } },
    { operation: "read_page", options: undefined },
  ]);
});

test("MCP list_pages advertises access and sort and forwards them unchanged", async () => {
  const descriptor = tools.find((tool) => tool.name === "list_pages");
  const { access, sort, cursor } = descriptor.inputSchema.properties;
  assert.deepEqual(access.enum, ["owned", "shared"]);
  assert.deepEqual(sort.enum, ["activity", "created", "title"]);
  assert.match(access.description, /in_trash\/project_id/);
  assert.equal(cursor.type, "string");
  assert.deepEqual(descriptor.inputSchema.required, []);
  const calls = [];
  const response = await handleMcp(
    request("tools/call", {
      name: "list_pages",
      arguments: { access: "shared", sort: "created", limit: 5 },
    }),
    async (operation, args) => {
      calls.push({ operation, args });
      return Response.json({ pages: [], limit: 5, next_cursor: null });
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [
    {
      operation: "list_pages",
      args: { access: "shared", sort: "created", limit: 5 },
    },
  ]);
});

test("MCP advertises thread_ids for batch resolve and keeps the refusal's named IDs", async () => {
  const descriptor = tools.find((tool) => tool.name === "manage_page_comment");
  const { thread_id, thread_ids } = descriptor.inputSchema.properties;
  assert.equal(thread_id.type, "string");
  assert.deepEqual(
    { type: thread_ids.type, items: thread_ids.items },
    { type: "array", items: { type: "string" } },
  );
  assert.deepEqual(descriptor.inputSchema.required, ["nonce", "action"]);
  assert.match(descriptor.description, /thread_ids/);
  // Resolving keeps every message; a status change is not destructive.
  assert.equal(descriptor.annotations.destructiveHint, false);
  assert.equal(descriptor.annotations.idempotentHint, true);

  const calls = [];
  const refusal = {
    error:
      "1 of 2 comment threads not found; nothing was changed. not_found_thread_ids names them.",
    code: "invalid_comment_selector",
    not_found_thread_ids: ["gone"],
  };
  const response = await handleMcp(
    request("tools/call", {
      name: "manage_page_comment",
      arguments: {
        page_id: "page_x",
        nonce: "batch-1234",
        action: "resolve",
        thread_ids: ["kept", "gone"],
      },
    }),
    async (op, args) => {
      calls.push({ op, args });
      return Response.json(refusal, { status: 400 });
    },
  );
  const result = (await response.json()).result;
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, refusal);
  assert.deepEqual(calls[0].args.thread_ids, ["kept", "gone"]);
});

test("every write takes a nonce, a Page write a revision, and nothing takes heads or a retry token", () => {
  const schemas = JSON.stringify(tools);
  for (const name of [
    "retry_token",
    "idempotency_key",
    "base_heads",
    "expected_heads",
    "since_heads",
  ])
    assert.doesNotMatch(schemas, new RegExp(name), name);
  const unkeyed = new Set(["create_page_asset_upload"]);
  for (const tool of tools) {
    if (tool.annotations.readOnlyHint || unkeyed.has(tool.name)) continue;
    const { properties, required } = tool.inputSchema;
    assert.equal(properties.nonce?.type, "string", tool.name);
    // A preview changes nothing, so only a confirm needs one.
    assert.equal(
      required.includes("nonce"),
      !["purge_page", "delete_project", "delete_table"].includes(tool.name),
      tool.name,
    );
  }
  const edit = tools.find((tool) => tool.name === "edit_page").inputSchema;
  assert.ok(edit.required.includes("revision"));
  assert.equal(edit.properties.revision.type, "string");
  const move = tools.find((tool) => tool.name === "move_page").inputSchema;
  assert.deepEqual(move.required, ["page_id", "nonce"]);
});

test("tool schemas omit wire-bloat validation constraints enforced by the host", () => {
  const bloated = [
    "additionalProperties",
    "maxLength",
    "minLength",
    "minimum",
    "maximum",
    "minItems",
    "maxItems",
    "uniqueItems",
    "pattern",
  ];
  const visit = (schema, path) => {
    for (const keyword of bloated)
      if (keyword !== "pattern" || !path.endsWith(".add.highlight"))
        assert.equal(Object.hasOwn(schema, keyword), false, `${path} carries ${keyword}`);
    for (const [name, property] of Object.entries(schema.properties ?? {}))
      visit(property, `${path}.${name}`);
    if (schema.items) visit(schema.items, `${path}[]`);
  };
  for (const tool of listedTools({}, opted)) visit(tool.inputSchema, tool.name);
});

test("no MCP tool tells a caller to build its key from a prefix", () => {
  const schemas = JSON.stringify(tools);
  assert.doesNotMatch(schemas, /retry_key_prefix/);
  assert.doesNotMatch(schemas, /v1_/);
  for (const tool of tools) {
    const key = tool.inputSchema.properties?.nonce;
    if (key?.description) assert.doesNotMatch(key.description, /prefix/, tool.name);
  }
  const edit = tools.find((tool) => tool.name === "edit_page");
  assert.match(
    edit.description,
    /set_node: \{op, node_id, match_text \(omit for callout\/dataframe\)/,
  );
  const comments = tools.find((tool) => tool.name === "list_page_comments");
  assert.doesNotMatch(comments.inputSchema.properties.revision.description ?? "", /outline_offset/);
  assert.match(comments.description, /without Page content/);
});

test("pages:share scope gating omits sharing tools from tools/list while keeping WWW-Authenticate challenge on direct calls", async () => {
  const full = await handleMcp(request("tools/list"), async () => assert.fail("unexpected call"), {
    canShare: true,
  });
  const gated = await handleMcp(request("tools/list"), async () => assert.fail("unexpected call"), {
    canShare: false,
  });
  const fullTools = (await full.json()).result.tools;
  const gatedTools = (await gated.json()).result.tools;
  const shareNames = ["get_access", "manage_access"];
  for (const name of shareNames) {
    assert.ok(
      fullTools.some((t) => t.name === name),
      `full list includes ${name}`,
    );
    assert.ok(!gatedTools.some((t) => t.name === name), `gated list omits ${name}`);
  }
  const savedBytes =
    Buffer.byteLength(JSON.stringify(fullTools)) - Buffer.byteLength(JSON.stringify(gatedTools));
  assert.ok(savedBytes > 1300, `expected >1.3 KB savings, got ${savedBytes} B`);

  // Calling a gated share tool directly still hits invoke and returns the pages:share challenge.
  const direct = await handleMcp(
    new Request("https://pages.example/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: "Bearer pages_token_without_share",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "manage_access",
          arguments: {
            page_id: "33333333-3333-4333-8333-333333333333",
            action: "invite",
            email: "a@example.com",
            role: "viewer",
            expected_revision: 1,
            nonce: "n1",
          },
        },
      }),
    }),
    async (operation) => {
      assert.equal(operation, "manage_page_access");
      return Response.json(
        { code: "oauth_insufficient_scope", error: "Missing pages:share scope" },
        { status: 403 },
      );
    },
    { canShare: false },
  );
  const body = await direct.json();
  assert.equal(body.result.isError, true);
  assert.match(
    body.result._meta["mcp/www_authenticate"][0],
    /scope="pages:read pages:write pages:share"/,
  );

  // Initialize instructions mention sharing only when the connection lacks
  // pages:share, and then name both ways to share: approve the scope, or use
  // the Share button in the browser.
  const initFull = await (
    await handleMcp(
      request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      }),
      async () => assert.fail("unexpected call"),
      { canShare: true },
    )
  ).json();
  const initGated = await (
    await handleMcp(
      request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      }),
      async () => assert.fail("unexpected call"),
      { canShare: false },
    )
  ).json();
  assert.doesNotMatch(initFull.result.instructions, /Sharing is off/);
  assert.match(initGated.result.instructions, /Sharing is off \(no pages:share\)/);
  assert.match(initGated.result.instructions, /connects with OAuth and allows sharing/);
  assert.match(initGated.result.instructions, /browser's Share button/);
  assert.ok(
    initGated.result.instructions.length <= INSTRUCTIONS_BUDGET,
    `Gated server instructions are ${initGated.result.instructions.length} characters, over the budget of ${INSTRUCTIONS_BUDGET}.`,
  );
});

test("a connection lists the sharing tools only when told it may share", async () => {
  const names = (
    await (
      await handleMcp(request("tools/list"), async () => assert.fail("unexpected call"))
    ).json()
  ).result.tools.map((tool) => tool.name);
  assert.ok(names.includes("read_page"));
  assert.ok(names.includes("create_page_asset_upload"));
  for (const name of ["get_access", "manage_access"]) assert.ok(!names.includes(name), name);
});

test("a credential that can't be granted sharing gets the host's refusal and no OAuth challenge", async () => {
  // Arguments that fail validation still get the refusal, not a correction.
  for (const args of [{ project_id: "prj_1" }, {}]) {
    const response = await handleMcp(
      request("tools/call", { name: "get_access", arguments: args }),
      async () =>
        Response.json(
          { code: "sharing_not_allowed", error: "This credential can't manage sharing." },
          { status: 403 },
        ),
    );
    const { result } = await response.json();
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "sharing_not_allowed");
    assert.equal(result._meta?.["mcp/www_authenticate"], undefined);
  }
});

test("consolidated access and project tools route cleanly and retired names return tool_renamed", async () => {
  const seen = [];
  const invoke = async (operation, args) => {
    seen.push({ operation, args });
    return Response.json({ ok: true });
  };
  for (const [name, args, expectedOp, expectedArgs] of [
    ["get_access", { page_id: pageId }, "get_page_access", { page_id: pageId }],
    ["get_access", { project_id: "prj_1" }, "get_project_access", { project_id: "prj_1" }],
    ["list_projects", { project_id: "prj_1" }, "get_project", { project_id: "prj_1" }],
    [
      "list_projects",
      { project_id: "prj_1", space_id: "sp_x" },
      "get_project",
      { project_id: "prj_1", space_id: "sp_x" },
    ],
    ["list_projects", { limit: 10 }, "list_projects", { limit: 10 }],
    [
      "manage_project",
      { action: "create", title: "Demo", nonce: "n1" },
      "create_project",
      { title: "Demo", nonce: "n1" },
    ],
    [
      "manage_project",
      {
        action: "update",
        project_id: "prj_1",
        title: "Renamed",
        expected_revision: 2,
        nonce: "n2",
      },
      "update_project",
      { project_id: "prj_1", title: "Renamed", expected_revision: 2, nonce: "n2" },
    ],
  ]) {
    seen.length = 0;
    const res = await (
      await handleMcp(request("tools/call", { name, arguments: args }), invoke, { canShare: true })
    ).json();
    assert.equal(res.result.isError, undefined, `${name}: ${JSON.stringify(res)}`);
    assert.deepEqual(seen, [{ operation: expectedOp, args: expectedArgs }]);
  }

  // Invalid combinations fail cleanly before invoke(), distinguishing missing vs both IDs.
  for (const [name, args, pattern] of [
    ["get_access", {}, /requires page_id or project_id$/],
    ["get_access", { page_id: pageId, project_id: "prj_1" }, /never both$/],
    [
      "manage_access",
      { action: "invite", expected_revision: 1, nonce: "n" },
      /requires page_id or project_id$/,
    ],
    ["list_projects", { project_id: "prj_1", limit: 5 }, /does not take cursor or limit/],
    ["manage_project", { action: "delete", nonce: "n" }, /requires action 'create' or 'update'/],
    [
      "manage_project",
      { action: "create", project_id: "prj_1", title: "x", nonce: "n" },
      /does not take project_id or expected_revision/,
    ],
    [
      "manage_project",
      { action: "update", title: "x", nonce: "n" },
      /requires project_id and expected_revision/,
    ],
  ]) {
    const res = await (
      await handleMcp(
        request("tools/call", { name, arguments: args }),
        async () => assert.fail("must not invoke"),
        { canShare: true },
      )
    ).json();
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent.code, "invalid_arguments");
    assert.match(res.result.structuredContent.error, pattern);
  }

  // Host refusals naming the internal operation are rewritten to the MCP tool name.
  const pendingRes = await (
    await handleMcp(
      request("tools/call", {
        name: "manage_project",
        arguments: { action: "create", title: "Demo", nonce: "n1" },
      }),
      async (operation) => {
        assert.equal(operation, "create_project");
        return Response.json(
          {
            code: "project_pending",
            error:
              "This Project is still being created. Retry create_project with the same nonce and arguments.",
          },
          { status: 409 },
        );
      },
    )
  ).json();
  assert.equal(pendingRes.result.isError, true);
  assert.match(pendingRes.result.structuredContent.error, /Retry manage_project/);
  assert.doesNotMatch(pendingRes.result.structuredContent.error, /create_project/);

  // Retired names return tool_renamed naming the consolidated replacement.
  for (const [oldName, replacement] of [
    ["get_page_access", "get_access"],
    ["get_project_access", "get_access"],
    ["manage_page_access", "manage_access"],
    ["manage_project_access", "manage_access"],
    ["get_project", "list_projects"],
    ["create_project", "manage_project"],
    ["update_project", "manage_project"],
    ["list_comment_activity", "list_page_comments"],
  ]) {
    const res = await (
      await handleMcp(request("tools/call", { name: oldName, arguments: {} }), async () =>
        assert.fail("must not invoke"),
      )
    ).json();
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent.code, "tool_renamed");
    assert.match(res.result.structuredContent.error, new RegExp(replacement));
  }
});

test("list_page_comments without a Page reads the agents queue, with links and no person fields", async () => {
  const seen = [];
  const row = {
    page_id: pageId,
    title: "Launch plan",
    source: "owned",
    page_truncated: false,
    thread_id: "thread-1",
    status: "open",
    quote: "Friday",
    opening: "Which Friday?",
    message_count: 1,
    participating: false,
    actors: [{ principal: "person", driver: "browser", agent: null }],
    last: {
      message_id: "m1",
      created_at: "2026-12-01T10:00:00.000Z",
      author: { principal: "person", name: "Ada", driver: "browser", agent: null },
      preview: "Which Friday?",
    },
    activity_seq: 7,
    unread: true,
  };
  const invoke = async (operation, args) => {
    seen.push({ operation, args });
    return Response.json({
      threads: [row],
      cursor: 7,
      next_before: null,
      partial: false,
      unread: { total: 1, shared: 0, waiting: 0, pages: { [pageId]: 1 } },
      principal: "person",
    });
  };
  const call = async (args) =>
    (
      await (
        await handleMcp(
          request("tools/call", { name: "list_page_comments", arguments: args }),
          invoke,
        )
      ).json()
    ).result;
  const result = await call({ after: 3, limit: 10 });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(seen, [
    { operation: "list_comment_inbox", args: { after: 3, limit: 10, view: "agents" } },
  ]);
  assert.deepEqual(result.structuredContent, {
    threads: [
      {
        page_id: pageId,
        title: "Launch plan",
        url: `https://pages.example/p/${pageId}/Launch-plan?thread=thread-1`,
        thread_id: "thread-1",
        status: "open",
        quote: "Friday",
        opening: "Which Friday?",
        message_count: 1,
        actors: row.actors,
        last: row.last,
        activity_seq: 7,
      },
    ],
    cursor: 7,
    next_before: null,
    partial: false,
  });
  // No arguments is the cold read a new session makes.
  seen.length = 0;
  assert.equal((await call(undefined)).isError, undefined);
  assert.deepEqual(seen, [{ operation: "list_comment_inbox", args: { view: "agents" } }]);
  // A partial read gives no cursor: its cursor counts the threads it left
  // out. A row with a page_id that is not a Page id reads without a link,
  // and an answer with no thread list reads as partial and empty.
  const answer = async (body) =>
    (
      await (
        await handleMcp(
          request("tools/call", { name: "list_page_comments", arguments: {} }),
          async () => Response.json(body),
        )
      ).json()
    ).result.structuredContent;
  const partial = await answer({
    threads: [row, { ...row, page_id: "not-a-page", thread_id: "thread-2" }],
    cursor: 9,
    next_before: 4,
    partial: true,
  });
  assert.equal(partial.cursor, null);
  assert.equal(partial.next_before, 4);
  assert.equal(partial.partial, true);
  assert.deepEqual(
    partial.threads.map(({ thread_id, url }) => [thread_id, url]),
    [
      ["thread-1", `https://pages.example/p/${pageId}/Launch-plan?thread=thread-1`],
      ["thread-2", undefined],
    ],
  );
  assert.deepEqual(await answer({ principal: "person", unread: { total: 3 } }), {
    threads: [],
    cursor: null,
    next_before: null,
    partial: true,
  });
  // The one-Page form is unchanged.
  seen.length = 0;
  await call({ page_id: pageId, state: "all" });
  assert.deepEqual(seen, [
    { operation: "list_page_comments", args: { page_id: pageId, state: "all" } },
  ]);

  // Waiting on a Page reads the queue for that Page alone.
  for (const watch of [{ wait_seconds: 50 }, { after: 3, wait_seconds: 50, limit: 5 }]) {
    seen.length = 0;
    const watched = await call({ page_id: pageId, ...watch });
    assert.equal(watched.structuredContent.cursor, 7);
    assert.deepEqual(seen, [
      { operation: "list_comment_inbox", args: { page_id: pageId, ...watch, view: "agents" } },
    ]);
  }

  // Arguments of the other form are refused before anything runs.
  for (const [args, pattern] of [
    [
      { state: "open" },
      /reads your queue and takes only after, before, limit, wait_seconds, mention, agent, not `state`/,
    ],
    [{ node_id: "n1" }, /not `node_id`/],
    [{ thread_ids: ["thread-1"] }, /not `thread_ids`/],
    [{ view: "unread" }, /not `view`/],
    [{ page_id: pageId, limit: 5 }, /only beside after or wait_seconds/],
    [{ page_id: pageId, before: 5 }, /only beside after or wait_seconds/],
    [{ page_id: pageId, mention: "laptop" }, /only beside after or wait_seconds/],
    [{ page_id: pageId, agent: "laptop" }, /only beside after or wait_seconds/],
    [{ page_id: pageId, wait_seconds: 5, state: "all" }, /watches one Page.*not `state`/],
    [{ project_id: "prj_1", limit: 5 }, /with project_id/],
    [{ project_id: "prj_1", page_id: pageId, after: 5 }, /with project_id/],
  ]) {
    const refused = (
      await (
        await handleMcp(
          request("tools/call", { name: "list_page_comments", arguments: args }),
          async () => assert.fail("must not invoke"),
        )
      ).json()
    ).result;
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.code, "invalid_arguments", JSON.stringify(args));
    assert.match(refused.structuredContent.error, pattern);
  }

  // A host refusal names the tool the agent called, not the inbox read.
  const off = (
    await (
      await handleMcp(
        request("tools/call", { name: "list_page_comments", arguments: {} }),
        async () =>
          Response.json(
            {
              error: "list_comment_inbox: the comment inbox is not available",
              code: "comment_inbox_unavailable",
            },
            { status: 404 },
          ),
      )
    ).json()
  ).result;
  assert.equal(off.isError, true);
  assert.equal(off.structuredContent.code, "comment_inbox_unavailable");
  assert.doesNotMatch(off.structuredContent.error, /list_comment_inbox/);
});

test("MCP treats empty strings as omitted for optional string arguments without dropping meaningful empties or guards", async () => {
  const seen = [];
  const call = async (name, args) => {
    seen.length = 0;
    const response = await handleMcp(
      request("tools/call", { name, arguments: args }),
      async (operation, forwarded) => {
        seen.push({ operation, args: forwarded });
        return Response.json({ ok: true });
      },
      { canShare: true },
    );
    return (await response.json()).result;
  };

  // Optional selectors, filters, and cursors sent as "" are omitted before routing.
  await call("list_pages", {
    access: "owned",
    cursor: "",
    in_trash: false,
    kind: "",
    limit: 10,
    project_id: "",
    query: "",
    sort: "activity",
    tags: "",
  });
  assert.deepEqual(seen, [
    {
      operation: "list_pages",
      args: { access: "owned", in_trash: false, limit: 10, sort: "activity" },
    },
  ]);

  await call("list_projects", { cursor: "", limit: 15, project_id: "" });
  assert.deepEqual(seen, [{ operation: "list_projects", args: { limit: 15 } }]);

  await call("search_pages", {
    access: "shared",
    limit: 10,
    project_id: "",
    query: "",
    sort: "relevance",
  });
  assert.deepEqual(seen, [
    {
      operation: "search_pages",
      args: { access: "shared", limit: 10, query: "", sort: "relevance" },
    },
  ]);

  await call("read_page", {
    page_id: pageId,
    project_id: "",
    revision: "",
    section: "",
    source_id: "",
    view_id: "",
  });
  assert.deepEqual(seen, [
    { operation: "read_page", args: { page_id: pageId, projection: "annotated" } },
  ]);

  await call("get_access", { page_id: pageId, project_id: "" });
  assert.deepEqual(seen, [{ operation: "get_page_access", args: { page_id: pageId } }]);

  await call("list_page_comments", { page_id: "", project_id: "", limit: 5, state: "" });
  assert.deepEqual(seen, [{ operation: "list_comment_inbox", args: { limit: 5, view: "agents" } }]);

  await call("manage_project", {
    action: "create",
    project_id: "",
    title: "Demo",
    description: "",
    nonce: "n1",
  });
  assert.deepEqual(seen, [
    { operation: "create_project", args: { title: "Demo", description: "", nonce: "n1" } },
  ]);

  // Meaningful empty strings, null values, write guards, required fields, nested ops,
  // whitespace, and unknown keys stay intact.
  await call("manage_project", {
    action: "update",
    project_id: "prj_1",
    expected_revision: 2,
    description: "",
    nonce: "n2",
  });
  assert.deepEqual(seen, [
    {
      operation: "update_project",
      args: { project_id: "prj_1", expected_revision: 2, description: "", nonce: "n2" },
    },
  ]);

  await call("create_page", {
    title: "Blank",
    markdown: "",
    project_id: "",
    parent_id: "",
    nonce: "n3",
  });
  assert.deepEqual(seen, [
    { operation: "create_page", args: { title: "Blank", markdown: "", nonce: "n3" } },
  ]);

  await call("delete_page", { page_id: pageId, revision: "", nonce: "n4" });
  assert.deepEqual(seen, [
    { operation: "delete_page", args: { page_id: pageId, revision: "", nonce: "n4" } },
  ]);

  await call("move_page", { page_id: pageId, project_id: null, parent_id: "", nonce: "n5" });
  assert.deepEqual(seen, [
    { operation: "move_page", args: { page_id: pageId, project_id: null, nonce: "n5" } },
  ]);

  await call("edit_page", {
    page_id: pageId,
    project_id: "",
    revision: "",
    nonce: "",
    operations: [{ op: "replace_match", node_id: "n1", match_text: "old", replacement: "" }],
  });
  assert.deepEqual(seen, [
    {
      operation: "edit_page",
      args: {
        page_id: pageId,
        revision: "",
        nonce: "",
        operations: [{ op: "replace_match", node_id: "n1", match_text: "old", replacement: "" }],
      },
    },
  ]);

  await call("list_pages", { tags: " ", bogus: "" });
  assert.deepEqual(seen, [{ operation: "list_pages", args: { tags: " ", bogus: "" } }]);

  // Stripping empty IDs still refuses a call with no target.
  const emptyAccess = await call("get_access", { page_id: "", project_id: "" });
  assert.equal(emptyAccess.isError, true);
  assert.equal(emptyAccess.structuredContent.code, "invalid_arguments");
  assert.match(emptyAccess.structuredContent.error, /requires page_id or project_id$/);
});
