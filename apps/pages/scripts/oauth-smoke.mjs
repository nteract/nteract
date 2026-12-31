// Real local OIDC/PKCE/consent and MCP SDK qualification. No hosted credentials.
import { launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { expect } from "@playwright/test";
import { Client, StreamableHTTPClientTransport, auth } from "@modelcontextprotocol/client";
import { redirectingClient } from "./fixtures/local-api-keys.mjs";
import { purgeTrashedFixture } from "./purge-fixture.mjs";
import { OAUTH_REFRESH_REUSE_SECONDS } from "../shared/oauth-grant.ts";

// A failed browser navigation can include the callback URL in its diagnostics.
function redactOAuth(message) {
  return message
    .replace(/([?&]code=)[^&\s"'<>]+/gi, "$1[redacted]")
    .replace(/pages_(?:at|rt)_[A-Za-z0-9_-]+/g, "[redacted]");
}

export async function runOAuthSmoke({ origin, output, restart, ownerKey } = {}) {
  const base = new URL(origin);
  assert.equal(base.origin, origin);
  assert.equal(base.protocol, "http:");
  assert.equal(base.hostname, "localhost");
  assert.equal(base.username + base.password, "");
  await mkdir(output, { recursive: true });
  const report = { completed: [], errors: [], sdk: "@modelcontextprotocol/client" };
  const complete = (step) => {
    report.completed.push(step);
    console.log(`[OAuth E2E] ${step}`);
  };
  const retry = (_read) => {
    return {
      nonce: crypto.randomUUID(),
    };
  };
  const clients = new Set();
  const browser = await launchSmokeBrowser({ isolateNetwork: true });
  let owner, collaborator, pageId;
  const endpoint = origin + "/mcp";
  const callback = origin + "/oauth/test/callback";
  const clientId = "pages-local-e2e";
  const chatgptCallback = "https://chatgpt.com/connector_platform_oauth_redirect";
  const kiloCallback = "http://127.0.0.1:19876/mcp/oauth/callback";
  const registeredCallback = redirectingClient.redirect_uris[0];
  const canonicalCallback = "https://agent.example/callback";
  const local = { id: clientId, name: "Local test client", callback };
  const chatgpt = { id: "pages-chatgpt", name: "ChatGPT", callback: chatgptCallback };
  const kilo = { id: "pages-kilo", name: "Kilo", callback: kiloCallback };
  const redirecting = {
    id: redirectingClient.client_id,
    name: "agent.example",
    callback: registeredCallback,
    landing: canonicalCallback,
  };
  const callbackHits = new Map();
  // Match ChatGPT's ordinary resource scopes: refresh eligibility comes from
  // the explicit connection consent, not an offline_access resource permission.
  const fullScope = "pages:read pages:write";
  // Reject unexpected destinations rather than accidentally exercising a public provider.
  const localFetch = (input, options = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, origin, "OAuth SDK attempted an external request");
    return fetch(input, {
      ...options,
      redirect: "manual",
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
    });
  };
  async function browserPage() {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.on("pageerror", (error) => report.errors.push(redactOAuth(error.message)));
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/oauth/authorize" && request.method() === "POST")
        report.lastConsentRequest = {
          origin: request.headers().origin ?? null,
          fetchSite: request.headers()["sec-fetch-site"] ?? null,
        };
    });
    // CDP pauses each hop, so Chromium follows the fixture's 308 itself.
    const network = await context.newCDPSession(page);
    network.on("Fetch.requestPaused", async ({ requestId, request, resourceType }) => {
      try {
        const url = new URL(request.url);
        const destination = url.origin + url.pathname;
        if (
          [callback, chatgptCallback, kiloCallback, registeredCallback, canonicalCallback].includes(
            destination,
          )
        ) {
          assert.equal(request.method, "GET");
          assert.equal(resourceType, "Document");
          if (url.searchParams.has("code") || url.searchParams.has("error")) {
            assert.ok(
              !new Headers(request.headers).has("referer"),
              "OAuth callback received a referrer",
            );
          }
          callbackHits.set(destination, (callbackHits.get(destination) ?? 0) + 1);
          if (destination === registeredCallback) {
            await network.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: 308,
              responseHeaders: [
                { name: "Location", value: canonicalCallback + url.search },
                { name: "Cache-Control", value: "no-store" },
              ],
            });
          } else {
            await network.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: 200,
              responseHeaders: [{ name: "Content-Type", value: "text/html" }],
              body: Buffer.from("<h1>Local OAuth callback received</h1>").toString("base64"),
            });
          }
        } else if (url.origin === origin) {
          // A page that navigates or closes drops its paused requests, such as
          // the viewer's /health check on a visibility change. Releasing one
          // then fails with "Invalid InterceptionId"; it never left the browser.
          await network.send("Fetch.continueRequest", { requestId }).catch((error) => {
            if (!/Invalid InterceptionId/.test(error.message)) throw error;
          });
        } else {
          report.errors.push(`Unexpected browser destination: ${url.origin}${url.pathname}`);
          await network.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        }
      } catch (error) {
        report.errors.push(`Browser interception failed: ${error.name}`);
        await network
          .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
          .catch(() => {});
      }
    });
    await network.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    });
    return page;
  }
  function provider(scope, { id, callback: redirectUrl }) {
    const data = { state: crypto.randomUUID() };
    return {
      data,
      redirectUrl,
      clientMetadata: {
        client_name: "Pages local OAuth qualification",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope,
      },
      state: () => data.state,
      clientInformation: () => ({ client_id: id, token_endpoint_auth_method: "none" }),
      tokens: () => data.tokens,
      saveTokens: (tokens) => {
        data.tokens = tokens;
      },
      saveCodeVerifier: (value) => {
        data.verifier = value;
      },
      codeVerifier: () => data.verifier,
      redirectToAuthorization: (url) => {
        data.authorization = url;
      },
      saveDiscoveryState: (value) => {
        data.discovery = value;
      },
      discoveryState: () => data.discovery,
    };
  }
  async function startGrant(
    page,
    scope,
    { fresh = false, cancel = false, screenshots = false, share = false, fixture = local } = {},
  ) {
    const client = provider(scope, fixture);
    const countBefore = callbackHits.get(fixture.callback) ?? 0;
    const result = await auth(client, { serverUrl: endpoint, scope, fetchFn: localFetch });
    assert.equal(result, "REDIRECT");
    assert.equal(client.data.authorization.searchParams.get("resource"), endpoint);
    assert.equal(client.data.authorization.searchParams.get("code_challenge_method"), "S256");
    await page.goto(client.data.authorization.href, { waitUntil: "domcontentloaded" });
    if (fresh) {
      await expect(page.getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
      await page.getByRole("link", { name: "Sign in", exact: true }).click();
    }
    await expect(
      page.getByRole("heading", {
        name: `Connect ${fixture.name} to Pages`,
      }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Allow access", exact: true })).toBeVisible();
    if (screenshots) {
      await page.screenshot({ path: `${output}/oauth-consent-wide.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: `${output}/oauth-consent-narrow.png`, fullPage: true });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    if (scope.includes("pages:write")) {
      const sharing = page.getByRole("checkbox", { name: "Also let this agent manage sharing" });
      await expect(sharing).not.toBeChecked();
      if (share) await sharing.check();
    }
    const approval = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/oauth/authorize" &&
        response.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: cancel ? "Cancel" : "Allow access", exact: true })
      .click();
    assert.equal((await approval).status(), 200);
    await expect(
      page.getByRole("heading", { name: cancel ? "Connection canceled" : "Access approved" }),
    ).toBeVisible();
    assert.ok(
      page.url() === origin + "/oauth/authorize",
      "Expected same-origin consent completion",
    );
    const link = page.getByRole("link", {
      name: `Return to ${new URL(fixture.callback).host}`,
      exact: true,
    });
    if (screenshots) {
      for (const [width, height, size] of [
        [390, 844, "narrow"],
        [1280, 900, "wide"],
      ]) {
        await page.setViewportSize({ width, height });
        await expect(link).toBeInViewport();
        await page.screenshot({ path: `${output}/oauth-return-${size}.png` });
      }
    }
    await link.click();
    await page.waitForURL(
      (url) => url.origin + url.pathname === (fixture.landing ?? fixture.callback),
      {
        waitUntil: "domcontentloaded",
        timeout: 15000,
      },
    );
    await expect(
      page.getByRole("heading", { name: "Local OAuth callback received" }),
    ).toBeVisible();
    assert.equal(callbackHits.get(fixture.callback), countBefore + 1);
    const returned = new URL(page.url());
    assert.equal(returned.searchParams.get("state"), client.data.state);
    assert.equal(returned.searchParams.get("iss"), origin);
    if (cancel) {
      assert.equal(returned.searchParams.get("error"), "access_denied");
      assert.equal(returned.searchParams.has("code"), false);
      return client;
    }
    const code = returned.searchParams.get("code");
    assert.ok(code);
    assert.equal(
      await auth(client, {
        serverUrl: endpoint,
        authorizationCode: code,
        iss: returned.searchParams.get("iss"),
        fetchFn: localFetch,
      }),
      "AUTHORIZED",
    );
    assert.ok(client.data.tokens.access_token.startsWith("pages_at_"));
    assert.equal(
      client.data.tokens.scope.split(" ").includes("pages:write"),
      scope.includes("pages:write"),
    );
    assert.equal(client.data.tokens.scope.split(" ").includes("pages:share"), share);
    client.data.authorizationCode = code;
    return client;
  }
  async function form(path, values) {
    return localFetch(origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(values),
    });
  }
  async function sessionApi(page, path, body) {
    return page.evaluate(
      async ({ path, body }) => {
        const result = await fetch(path, {
          method: body === undefined ? "GET" : "POST",
          headers: { "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: result.status, body: await result.json() };
      },
      { path, body },
    );
  }
  async function sdkConnection(provider) {
    const client = new Client({ name: "Pages local OAuth test", version: "1" });
    clients.add(client);
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      authProvider: provider,
      fetch: localFetch,
      requestInit: { headers: { "X-Pages-Driver": "OAuth E2E" } },
    });
    await client.connect(transport, { timeout: 20000 });
    return client;
  }
  async function call(client, name, args = {}, allowed = true) {
    const result = await client.callTool({ name, arguments: args }, { timeout: 20000 });
    assert.equal(result.isError === true, !allowed, `${name}: ${JSON.stringify(result)}`);
    return result.content?.[0]?.type === "text" ? JSON.parse(result.content[0].text) : result;
  }
  async function patch(client, text, allowed = true) {
    const read = await call(client, "read_page", { page_id: pageId });
    return call(
      client,
      "edit_page",
      {
        page_id: pageId,
        revision: read.revision,
        ...retry(read),
        operations: [
          {
            op: "replace_match",
            node_id: read.outline.entries[0].node_id,
            match_text: "garden",
            replacement: text,
          },
        ],
      },
      allowed,
    );
  }
  /** The draft and the 2026-07-28 extension on the same MCP endpoint. */
  async function events(token, method, params, beta = false) {
    const version = "2026-07-28";
    const meta = {
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientInfo": { name: "Pages OAuth E2E", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {
        extensions: { "io.modelcontextprotocol/events": {} },
      },
    };
    const response = await localFetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(beta && {
          "MCP-Protocol-Version": version,
          "Mcp-Method": method,
          "Mcp-Name": params.name,
        }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: beta ? { ...params, _meta: meta } : params,
      }),
    });
    const { result, error } = await response.json();
    assert.equal(error, undefined, `${method}: ${JSON.stringify(error)}`);
    return result;
  }
  const webhookSecret = `whsec_${randomBytes(32).toString("base64")}`;
  const subscription = () => ({
    name: "comment.created",
    arguments: { page_id: pageId },
    delivery: {
      mode: "webhook",
      url: "https://receiver.example.com/e2e",
      secret: webhookSecret,
    },
  });
  const webhooks = async () => (await localFetch(origin + "/e2e/webhooks")).json();
  /** The owner comments in the browser. */
  async function personComments(body, address = { page_id: pageId }) {
    const read = await sessionApi(owner, "/api/tools", {
      operation: "read_page",
      arguments: address,
    });
    const added = await sessionApi(owner, "/api/tools", {
      operation: "manage_page_comment",
      arguments: {
        ...address,
        action: "add",
        node_id: read.body.outline.entries[0].node_id,
        body,
        revision: read.body.revision,
        nonce: crypto.randomUUID(),
      },
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
  }
  /** Wait for a signed draft comment or beta control envelope. */
  async function webhookFor(text, subscriptionId) {
    for (let tries = 0; tries < 60; tries++) {
      for (const { body, headers } of await webhooks()) {
        const event = JSON.parse(body);
        if (subscriptionId) {
          if (headers["X-MCP-Subscription-Id"] !== subscriptionId || event.type !== text) continue;
          assert.ok(headers["webhook-id"].startsWith(`msg_${text}_`));
        } else {
          if (event.data?.text !== text) continue;
          assert.equal(headers["webhook-id"], event.eventId);
        }
        const signed = createHmac("sha256", Buffer.from(webhookSecret.slice(6), "base64"))
          .update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`)
          .digest("base64");
        assert.equal(headers["webhook-signature"], `v1,${signed}`);
        return event;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`No webhook arrived for "${text}"`);
  }
  async function access(action) {
    const current = await sessionApi(owner, `/api/access?page=${pageId}`);
    assert.equal(current.status, 200);
    const response = await sessionApi(owner, `/api/access?page=${pageId}`, {
      ...action,
      expected_revision: current.body.access.revision,
      nonce: crypto.randomUUID(),
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  }
  async function bearerStatus(token, path = "/mcp") {
    const response = await localFetch(origin + path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(
        path === "/mcp"
          ? { jsonrpc: "2.0", id: 1, method: "tools/list" }
          : { operation: "list_pages", arguments: {} },
      ),
    });
    await response.body?.cancel();
    return response.status;
  }
  let ownerClient;
  try {
    // Probe without interception, with no cookies or credentials, before issuing
    // a code. If Chromium can resolve a public host, fail before OAuth begins.
    const networkProbe = await browser.newPage();
    try {
      await assert.rejects(
        networkProbe.goto("https://example.com/pages-oauth-network-check", { timeout: 5000 }),
        /net::ERR_NAME_NOT_RESOLVED/,
      );
    } finally {
      await networkProbe.close();
    }
    report.publicDnsDenied = true;
    complete(
      "Public DNS denied before OAuth; browser interception cannot fall through to external hosts",
    );
    // tools/list and ping are anonymous; initialize starts the OAuth challenge.
    const unauthenticated = await localFetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(unauthenticated.status, 401);
    assert.match(
      unauthenticated.headers.get("www-authenticate"),
      /resource_metadata=.*oauth-protected-resource\/mcp/,
    );
    await unauthenticated.body?.cancel();
    const resource = await (
      await localFetch(origin + "/.well-known/oauth-protected-resource/mcp")
    ).json();
    assert.equal(resource.resource, endpoint);
    assert.equal(resource.scopes_supported.includes("offline_access"), false);
    const server = await (
      await localFetch(origin + "/.well-known/oauth-authorization-server")
    ).json();
    assert.deepEqual(server.token_endpoint_auth_methods_supported, ["none"]);
    assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
    assert.equal(server.authorization_response_iss_parameter_supported, true);
    complete("Public discovery, resource audience, S256 and issuer response metadata");
    owner = await browserPage();
    const ownerGrant = await startGrant(owner, fullScope, { fresh: true, screenshots: true });
    ownerClient = await sdkConnection(ownerGrant);
    const inventory = await ownerClient.listTools();
    assert.ok(inventory.tools.some((tool) => tool.name === "read_page"));
    assert.ok(inventory.tools.some((tool) => tool.name === "edit_page"));
    const sharingTools = async (client) =>
      (await client.listTools()).tools
        .map((tool) => tool.name)
        .filter((name) => ["get_access", "manage_access"].includes(name));
    assert.deepEqual(await sharingTools(ownerClient), []);
    const catalog = await call(ownerClient, "list_pages");
    const created = await call(ownerClient, "create_page", {
      title: "Local OAuth garden",
      markdown: "A shared garden.",
      ...retry(catalog),
    });
    pageId = created.page_id;
    assert.ok(pageId);
    assert.ok(
      (await call(ownerClient, "list_pages")).pages.some((page) => page.page_id === pageId),
    );
    await patch(ownerClient, "garden with OAuth");
    assert.match(
      JSON.stringify(await call(ownerClient, "read_page", { page_id: pageId })),
      /garden with OAuth/,
    );
    complete(
      "Fresh browser OIDC login, consent, SDK PKCE exchange, initialize/list/create/read/edit",
    );
    const sharingClient = await sdkConnection(await startGrant(owner, fullScope, { share: true }));
    assert.deepEqual(await sharingTools(sharingClient), ["get_access", "manage_access"]);
    await call(sharingClient, "get_access", { page_id: pageId });
    complete("Sharing tools appear and work only after the person checks the consent box");
    await startGrant(owner, "pages:read", { cancel: true });
    complete("Canceled consent returns access_denied, state and issuer without a code");
    const chatgptGrant = await startGrant(owner, fullScope, { fixture: chatgpt });
    const chatgptClient = await sdkConnection(chatgptGrant);
    await call(chatgptClient, "read_page", { page_id: pageId });
    await startGrant(owner, "pages:read", { fixture: chatgpt, cancel: true });
    assert.equal(callbackHits.get(chatgptCallback), 2);
    report.crossOriginCallbacks = {
      intercepted: callbackHits.get(chatgptCallback),
      allowed: 1,
      canceled: 1,
    };
    complete(
      "Chromium Allow and Cancel navigate to exact ChatGPT callback under CSP; callback requests intercepted locally",
    );
    const redirectedGrant = await startGrant(owner, "pages:read", { fixture: redirecting });
    await call(await sdkConnection(redirectedGrant), "read_page", { page_id: pageId });
    await startGrant(owner, "pages:read", { fixture: redirecting, cancel: true });
    assert.equal(callbackHits.get(canonicalCallback), 2);
    complete(
      "Chromium followed the fixture callback's cross-host 308 on Allow and Cancel. The SDK exchanged the code using the registered URI and read the Page.",
    );
    const kiloGrant = await startGrant(owner, fullScope, { fixture: kilo });
    const kiloClient = await sdkConnection(kiloGrant);
    await call(kiloClient, "read_page", { page_id: pageId });
    await startGrant(owner, "pages:read", { fixture: kilo, cancel: true });
    assert.equal(callbackHits.get(kiloCallback), 2);
    report.kiloCallbacks = {
      intercepted: callbackHits.get(kiloCallback),
      allowed: 1,
      canceled: 1,
      callback: kiloCallback,
      qualification: "Local HTTP Pages origin; deployed HTTPS origin remains unverified",
    };
    complete(
      "Chromium Allow and Cancel navigate to exact Kilo loopback callback under CSP; intercepted locally, SDK exchange and MCP read pass",
    );
    // Return the authenticated tab to Pages before using browser-session APIs.
    await owner.goto(callback, { waitUntil: "domcontentloaded" });
    const replayGrant = await startGrant(owner, fullScope);
    const replayCode = await form("/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code: replayGrant.data.authorizationCode,
      redirect_uri: callback,
      code_verifier: replayGrant.data.verifier,
      resource: endpoint,
    });
    assert.equal(replayCode.status, 400);
    assert.equal((await replayCode.json()).error, "invalid_grant");
    assert.equal(await bearerStatus(replayGrant.data.tokens.access_token), 401);
    const replayRefresh = await form("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: replayGrant.data.tokens.refresh_token,
      client_id: clientId,
      resource: endpoint,
    });
    assert.equal(replayRefresh.status, 400);
    assert.equal((await replayRefresh.json()).error, "invalid_grant");
    complete(
      "Bound authorization-code replay rejects and revokes its disposable access/refresh grant",
    );
    const readerGrant = await startGrant(owner, "pages:read");
    const reader = await sdkConnection(readerGrant);
    await call(reader, "read_page", { page_id: pageId });
    await patch(reader, "forbidden scope write", false);
    assert.equal(await bearerStatus(ownerGrant.data.tokens.access_token, "/api/tools"), 403);
    complete("Read-only OAuth denies edits; MCP token cannot authorize browser/API routes");
    collaborator = await browserPage();
    const login = await collaborator
      .context()
      .request.get(origin + "/api/auth/login", { maxRedirects: 0 });
    assert.equal(login.status(), 302);
    const loginUrl = new URL(login.headers().location);
    loginUrl.searchParams.set("login_hint", "alice@localhost");
    await collaborator.goto(loginUrl.href, { waitUntil: "domcontentloaded" });
    await expect(collaborator.locator(".account-actions")).toBeVisible();
    const identity = (await sessionApi(collaborator, "/api/auth/session")).body.identity;
    assert.ok(identity?.principal);
    const collaboratorGrant = await startGrant(collaborator, fullScope);
    const collaboratorClient = await sdkConnection(collaboratorGrant);
    await call(collaboratorClient, "read_page", { page_id: pageId }, false);
    await access({ action: "invite", email: "alice@localhost", role: "editor" });
    await call(collaboratorClient, "read_page", { page_id: pageId });
    await patch(collaboratorClient, "garden with collaborators");
    await access({ action: "set_role", principal: identity.principal, role: "viewer" });
    await call(collaboratorClient, "read_page", { page_id: pageId });
    await patch(collaboratorClient, "forbidden ACL write", false);
    await access({ action: "set_role", principal: identity.principal, role: null });
    await call(collaboratorClient, "read_page", { page_id: pageId }, false);
    assert.ok(
      !(await call(collaboratorClient, "list_pages")).pages.some((page) => page.page_id === pageId),
    );
    complete(
      "Live OAuth grant obeys private default, invite, downgrade and Page revocation without reauth",
    );
    if (ownerKey) assert.equal(await bearerStatus(ownerKey), 200);
    complete(
      ownerKey
        ? "Synthetic Anaconda API key still coexists with OAuth"
        : "API-key coexistence not requested",
    );
    const ownerToken = () => ownerGrant.data.tokens.access_token;
    assert.deepEqual(
      (await events(ownerToken(), "events/list", {})).events.map(({ name }) => name),
      ["comment.created", "page.updated"],
    );
    const { project_id } = await call(ownerClient, "manage_project", {
      action: "create",
      title: "Events fixture",
      nonce: crypto.randomUUID(),
    });
    assert.ok(project_id);
    const betaSubscription = {
      name: "comment.created",
      arguments: { project_id },
      delivery: {
        ...subscription().delivery,
        url: "https://receiver.example.com/e2e/reject-event",
      },
    };
    const beta = await events(ownerToken(), "events/subscribe", betaSubscription, true);
    await personComments("Project question", { project_id });
    const gap = await webhookFor("gap", beta.id);
    assert.match(gap.cursor, /^e1-/);
    const { preview_token } = await call(ownerClient, "delete_project", {
      project_id,
      action: "preview",
    });
    await call(ownerClient, "delete_project", {
      project_id,
      action: "confirm",
      preview_token,
      nonce: crypto.randomUUID(),
    });
    const ended = await webhookFor("terminated", beta.id);
    assert.equal(ended.error.code, -32024);
    complete(
      "A beta Project subscriber receives signed gap and termination notices through the workerd alarm",
    );
    const { cursor } = await events(ownerToken(), "events/poll", { name: "comment.created" });
    await events(ownerToken(), "events/subscribe", subscription());
    const queue = await call(ownerClient, "list_page_comments");
    const asked = Date.now();
    const held = call(ownerClient, "list_page_comments", {
      page_id: pageId,
      after: queue.cursor,
      wait_seconds: 15,
    });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await personComments("First question");
    assert.equal((await held).threads[0].last.preview, "First question");
    assert.ok(Date.now() - asked < 10_000, "the held read answered when the comment arrived");
    complete("A client that waits on one Page hears when a person comments there");
    const delivered = await webhookFor("First question");
    const polled = await events(ownerToken(), "events/poll", { name: "comment.created", cursor });
    assert.deepEqual(
      polled.events.map(({ eventId }) => eventId),
      [delivered.eventId],
    );
    complete("A person's comment reaches an MCP Events webhook and poll as one signed event");
    if (restart) {
      await Promise.all([...clients].map((client) => client.close()));
      clients.clear();
      await restart();
      ownerClient = await sdkConnection(ownerGrant);
      await call(ownerClient, "read_page", { page_id: pageId });
      await personComments("Second question");
      await webhookFor("Second question");
      complete("An MCP Events subscription survives a workerd restart");
      complete("Existing OAuth access token and Page survive a real workerd process restart");
    }
    const prior = ownerGrant.data.tokens.refresh_token;
    assert.ok(prior);
    assert.equal(
      await auth(ownerGrant, { serverUrl: endpoint, fetchFn: localFetch }),
      "AUTHORIZED",
    );
    assert.notEqual(ownerGrant.data.tokens.refresh_token, prior);
    await call(ownerClient, "read_page", { page_id: pageId });
    const spentAgain = () =>
      form("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: prior,
        client_id: clientId,
        resource: endpoint,
      });
    // Inside the reuse window a second process of the same client gets its own
    // tokens and the first one's keep working.
    const beside = await spentAgain();
    assert.equal(beside.status, 200);
    const besideTokens = await beside.json();
    assert.notEqual(besideTokens.refresh_token, ownerGrant.data.tokens.refresh_token);
    assert.equal(await bearerStatus(besideTokens.access_token), 200);
    assert.equal(await bearerStatus(ownerGrant.data.tokens.access_token), 200);
    complete("SDK refresh rotates tokens; a second use inside the reuse window issues beside it");
    await new Promise((resolve) => setTimeout(resolve, (OAUTH_REFRESH_REUSE_SECONDS + 2) * 1000));
    const replay = await spentAgain();
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, "invalid_grant");
    assert.equal(await bearerStatus(ownerGrant.data.tokens.access_token), 401);
    assert.equal(await bearerStatus(besideTokens.access_token), 401);
    complete("Replay after the reuse window revokes the grant and every descendant access token");
    const before = (await webhooks()).length;
    await personComments("Third question");
    // A live subscription's webhook leaves within a second of its comment.
    await new Promise((resolve) => setTimeout(resolve, 5000));
    assert.equal((await webhooks()).length, before);
    complete("A revoked grant's MCP Events subscription sends nothing more");
    const revoked = await form("/oauth/revoke", {
      token: collaboratorGrant.data.tokens.refresh_token,
      client_id: clientId,
    });
    assert.equal(revoked.status, 200);
    assert.equal(await bearerStatus(collaboratorGrant.data.tokens.access_token), 401);
    if (restart) {
      await Promise.all([...clients].map((client) => client.close()));
      clients.clear();
      await restart();
      assert.equal(await bearerStatus(ownerGrant.data.tokens.access_token), 401);
      assert.equal(await bearerStatus(collaboratorGrant.data.tokens.access_token), 401);
      assert.equal(await bearerStatus(readerGrant.data.tokens.access_token), 200);
      complete(
        "Explicit revocation and refresh replay tombstones survive restart; unrelated grant remains valid",
      );
    }
    assert.deepEqual(report.errors, []);
  } catch (error) {
    // Never record SDK exceptions containing a request, code or bearer credential.
    report.failure = {
      name: error.name,
      message: redactOAuth(error.message),
    };
    for (const [name, page] of [
      ["owner", owner],
      ["collaborator", collaborator],
    ])
      if (page)
        await page
          .screenshot({ path: `${output}/failure-${name}.png`, fullPage: true })
          .catch(() => {});
    throw new Error(report.failure.message);
  } finally {
    await Promise.all([...clients].map((client) => client.close().catch(() => {})));
    if (owner && pageId) {
      // A callback failure can leave this tab on the intercepted client origin.
      await owner.goto(callback, { waitUntil: "domcontentloaded" }).catch(() => {});
      const read = await sessionApi(owner, "/api/tools", {
        operation: "read_page",
        arguments: { page_id: pageId },
      }).catch(() => null);
      if (read?.status === 200) {
        const catalog = await sessionApi(owner, "/api/tools", {
          operation: "list_pages",
          arguments: {},
        });
        const deleted = await sessionApi(owner, "/api/tools", {
          operation: "delete_page",
          arguments: {
            page_id: pageId,
            revision: read.body.revision,
            ...retry(catalog.body),
          },
        }).catch(() => null);
        report.cleaned = deleted?.status === 200;
        if (report.cleaned) {
          const invoke = async (operation, args) => {
            const result = await sessionApi(owner, "/api/tools", { operation, arguments: args });
            if (result.status !== 200) throw Object.assign(Error(result.body?.error), result);
            return result.body;
          };
          await purgeTrashedFixture(invoke, pageId, async () =>
            retry(await invoke("list_pages", {})),
          ).catch((error) => {
            report.cleaned = false;
            report.cleanupFailure = { status: error.status, error: error.message };
          });
        } else report.cleanupFailure = { status: deleted?.status, error: deleted?.body?.error };
      }
    }
    await browser.close();
    await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2) + "\n");
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runOAuthSmoke({
    origin: process.env.PAGES_ORIGIN,
    output: process.env.PAGES_SCREENSHOTS || "/tmp/pages-oauth-browser",
  });
}
