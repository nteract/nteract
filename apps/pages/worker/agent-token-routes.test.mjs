// Agent credentials (a Pages OAuth token, a Kilo agent token) through every
// internal hop a tool forwards to, over real Catalog, Project and Page hosts
// (projects-fixture.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { secretHash } from "@nteract/session";
import { startLocalKiloHandoff } from "../scripts/fixtures/local-kilo-handoff.mjs";
import worker from "./index.ts";
import { Bucket } from "./source-bucket-fixture.mjs";
import { exchangeAuthorizationCode, issueAuthorizationCode } from "./oauth-store.ts";
import { world } from "./projects-fixture.mjs";

const origin = "https://pages.invalid";
const audience = "pages-test";
const secret = "kilo-exchange-fixture-secret-0123456789";
// The fixture replaces fetch; the fake Kilo needs the real one.
const send = globalThis.fetch;

async function oauthToken(env, identity, scope = "pages:read pages:write offline_access") {
  const verifier = "v".repeat(43);
  const client = {
    clientId: "https://chatgpt.com/oauth/client.json",
    redirectUri: "https://chatgpt.com/connector_platform/oauth_redirect",
    resource: `${origin}/mcp`,
  };
  const { code } = await issueAuthorizationCode(env, {
    ...client,
    scope,
    codeChallenge: await secretHash(verifier),
    identity,
  });
  const tokens = await exchangeAuthorizationCode(env, { ...client, code, codeVerifier: verifier });
  return tokens.access_token;
}

/** One MCP tools/call with `token` through the public gateway. */
async function mcp(env, token, name, args) {
  const response = await worker.fetch(
    new Request(`${origin}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    env,
  );
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const { result } = JSON.parse(text);
  return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
}

/** create_project, delete_project preview, then confirm, all as `token`. */
async function createAndDelete(env, token) {
  const created = await mcp(env, token, "manage_project", {
    action: "create",
    title: "Retiring",
    nonce: crypto.randomUUID(),
  });
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const projectId = created.body.project_id;
  const previewed = await mcp(env, token, "delete_project", {
    project_id: projectId,
    action: "preview",
  });
  assert.equal(previewed.isError, false, JSON.stringify(previewed.body));
  const deleted = await mcp(env, token, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: previewed.body.preview_token,
    nonce: crypto.randomUUID(),
  });
  assert.equal(deleted.isError, false, JSON.stringify(deleted.body));
  assert.deepEqual(deleted.body, { project_id: projectId, deleted: true });
}

test("a Pages OAuth token previews and confirms delete_project", async (t) => {
  const w = await world(t);
  t.mock.method(console, "info", () => {});
  const env = { ...w.env, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin };
  w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN = origin;
  const token = await oauthToken(env, {
    principal: w.owner,
    namespace: "user:anaconda-fixture",
    displayName: "Fixture Person",
  });
  await createAndDelete(env, token);
  await w.settle();
});

test("a Kilo agent token previews and confirms delete_project", async (t) => {
  const w = await world(t);
  t.mock.method(console, "info", () => {});
  const kilo = await startLocalKiloHandoff({ deployments: { [audience]: origin }, secret });
  t.after(() => kilo.close());
  t.mock.method(globalThis, "fetch", send);
  Object.assign(w.env, {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    PAGES_KILO_APP_URL: kilo.origin,
    PAGES_KILO_AUDIENCE: audience,
    PAGES_KILO_EXCHANGE_SECRET: secret,
  });
  const token = kilo.mintToken({ id: "deleting-agent", name: "Agent Person" }, { audience });
  await createAndDelete(w.env, token);
  assert.equal(kilo.exchanges().length, 1);
  await w.settle();
});

/** A Project member adds a Page to the owner's Project: the member's Catalog
 * forwards the creation to the owner's. */
async function memberCreates(env, { ownerToken, sharerToken = ownerToken, memberToken, member }) {
  env.PAGES_ASSETS = new Bucket();
  const created = await mcp(env, ownerToken, "manage_project", {
    action: "create",
    title: "Shared",
    nonce: crypto.randomUUID(),
  });
  assert.equal(created.isError, false, JSON.stringify(created.body));
  const projectId = created.body.project_id;
  const shared = await mcp(env, sharerToken, "manage_access", {
    project_id: projectId,
    action: "set_role",
    principal: member,
    role: "editor",
    expected_revision: 0,
    nonce: crypto.randomUUID(),
  });
  assert.equal(shared.isError, false, JSON.stringify(shared.body));
  const page = await mcp(env, memberToken, "create_page", {
    title: "From a member",
    project_id: projectId,
    nonce: crypto.randomUUID(),
  });
  assert.equal(page.isError, false, JSON.stringify(page.body));

  // A successful Page read alone doesn't prove the optional Project hop ran.
  const project = await mcp(env, ownerToken, "read_page", { project_id: projectId });
  assert.equal(project.isError, false, JSON.stringify(project.body));
  const seeded = await mcp(env, ownerToken, "edit_page", {
    project_id: projectId,
    revision: project.body.revision,
    nonce: crypto.randomUUID(),
    operations: [
      {
        op: "set_source",
        source_id: "chart",
        name: "Chart",
        media_type: "text/javascript",
        text: "export default function Chart() { return null; }",
      },
    ],
  });
  assert.equal(seeded.isError, false, JSON.stringify(seeded.body));
  const read = await mcp(env, memberToken, "read_page", { page_id: page.body.page_id });
  assert.equal(read.isError, false, JSON.stringify(read.body));
  assert.deepEqual(read.body.project_sources, [
    { source_id: "chart", name: "Chart", source_revision: "1" },
  ]);
  // Clients often serialize optional fields even on the first read.
  const withDefaults = await mcp(env, memberToken, "read_page", {
    page_id: page.body.page_id,
    include_images: false,
    max_images: 4,
    max_image_bytes: 5242880,
    outline: "nodes",
    outline_offset: 0,
    outline_limit: 50,
    max_bytes: 131072,
  });
  assert.equal(withDefaults.isError, false, JSON.stringify(withDefaults.body));
  assert.deepEqual(withDefaults.body.project_sources, read.body.project_sources);
}

test("a Project member adds a Page and discovers modules with a Pages OAuth token", async (t) => {
  const w = await world(t);
  t.mock.method(console, "info", () => {});
  w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN = origin;
  const identity = (principal) => ({
    principal,
    namespace: "user:anaconda-fixture",
    displayName: principal,
  });
  const issue = async (principal) => {
    const verifier = "v".repeat(43);
    const client = {
      clientId: "https://chatgpt.com/oauth/client.json",
      redirectUri: "https://chatgpt.com/connector_platform/oauth_redirect",
      resource: `${origin}/mcp`,
    };
    const { code } = await issueAuthorizationCode(w.env, {
      ...client,
      scope: "pages:read pages:write pages:share offline_access",
      codeChallenge: await secretHash(verifier),
      identity: identity(principal),
    });
    return (await exchangeAuthorizationCode(w.env, { ...client, code, codeVerifier: verifier }))
      .access_token;
  };
  await memberCreates(w.env, {
    ownerToken: await issue(w.owner),
    memberToken: await issue(w.member),
    member: w.member,
  });
  await w.settle();
});

test("a Project member adds a Page and discovers modules with a Kilo agent token", async (t) => {
  const w = await world(t);
  t.mock.method(console, "info", () => {});
  const kilo = await startLocalKiloHandoff({ deployments: { [audience]: origin }, secret });
  t.after(() => kilo.close());
  t.mock.method(globalThis, "fetch", send);
  Object.assign(w.env, {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    PAGES_KILO_APP_URL: kilo.origin,
    PAGES_KILO_AUDIENCE: audience,
    PAGES_KILO_EXCHANGE_SECRET: secret,
  });
  await memberCreates(w.env, {
    ownerToken: kilo.mintToken({ id: "sharing-owner" }, { audience }),
    // A Kilo token can't share, so the owner shares through an OAuth grant.
    sharerToken: await oauthToken(
      w.env,
      {
        principal: "user:kilo:sharing-owner",
        namespace: "user:kilo",
        displayName: "Sharing Owner",
      },
      "pages:read pages:write pages:share offline_access",
    ),
    memberToken: kilo.mintToken({ id: "sharing-member" }, { audience }),
    member: "user:kilo:sharing-member",
  });
  // The same owner's Kilo token can neither read nor change sharing.
  const ownerToken = kilo.mintToken({ id: "sharing-owner" }, { audience });
  const { body: listed } = await mcp(w.env, ownerToken, "list_projects", {});
  const [{ project_id }] = listed.projects;
  for (const [name, args] of [
    ["get_access", { project_id }],
    [
      "manage_access",
      {
        project_id,
        action: "set_role",
        principal: "user:kilo:sharing-member",
        role: null,
        expected_revision: 1,
        nonce: crypto.randomUUID(),
      },
    ],
  ]) {
    const refused = await mcp(w.env, ownerToken, name, args);
    assert.equal(refused.isError, true, name);
    assert.equal(refused.body.code, "sharing_not_allowed", name);
  }
  const kept = await mcp(
    w.env,
    kilo.mintToken({ id: "sharing-member" }, { audience }),
    "list_projects",
    {
      project_id,
    },
  );
  assert.equal(kept.body.role, "editor");
  await w.settle();
});

test("the public gateway answers 404 for every internal path", async (t) => {
  const w = await world(t);
  const kilo = await startLocalKiloHandoff({ deployments: { [audience]: origin }, secret });
  t.after(() => kilo.close());
  t.mock.method(globalThis, "fetch", send);
  Object.assign(w.env, {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    PAGES_KILO_APP_URL: kilo.origin,
    PAGES_KILO_AUDIENCE: audience,
    PAGES_KILO_EXCHANGE_SECRET: secret,
  });
  const token = kilo.mintToken({ id: "probing-agent" }, { audience });
  for (const path of [
    "/internal/catalog",
    "/internal/tool",
    "/internal/create",
    "/internal/project-create",
    "/internal/project-modules",
    "/internal/trash",
    "/internal/restore",
    "/internal/purge",
    "/internal/assets/authorize",
    "/internal/content-impact",
    "/internal/space/create",
    "/internal/space/read",
    "/internal/space/update",
    "/internal/space/delete",
    "/internal/space/access",
    "/internal/access",
  ])
    for (const method of ["GET", "POST"]) {
      const response = await worker.fetch(
        new Request(`${origin}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
          ...(method === "POST" && { body: "{}" }),
        }),
        w.env,
      );
      assert.equal(response.status, 404, `${method} ${path}`);
    }
  assert.deepEqual(kilo.exchanges(), []);
});
