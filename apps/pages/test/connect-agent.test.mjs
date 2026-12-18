import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import worker from "../worker/index.ts";
import { agentConnectionSetup } from "../connect-agent.ts";
import { identityProvider } from "../identity-provider.ts";
import { COMMITTED_CARD, socialCardUrl } from "../worker/site-tags.ts";
import {
  checkAccountCommand,
  cimdClientMetadataExample,
  claudeCodeAddCommand,
  claudeCodeHeaderHelper,
  codexConfig,
  kiloApiKeyConfig,
  kiloConfig,
  pagesAgentEnvrc,
  setupPrompt,
} from "../agent-client-setup.ts";
const origin = "https://page10.runtimed.run";
const env = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL: "https://anaconda.com/api/auth/sessions/whoami",
  get DB() {
    throw Error("Public setup must not read an account");
  },
  get ASSETS() {
    throw Error("Public setup must not load the editor shell");
  },
};

test("setup is public, uses configured destinations, and never reflects credentials or request URLs", async (t) => {
  t.mock.method(globalThis, "fetch", () => {
    throw Error("No credential verification on the setup page");
  });
  const response = await worker.fetch(
    new Request("https://attacker.invalid/connect?token=secret-query", {
      headers: {
        authorization: "Bearer secret-key",
        cookie: "secret-cookie",
        "x-forwarded-host": "attacker.invalid",
      },
    }),
    env,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(response.headers.get("content-security-policy"), /form-action 'none'/);
  const html = await response.text();
  for (const forbidden of [
    "secret-query",
    "secret-key",
    "secret-cookie",
    "attacker.invalid",
    "/app.js",
  ])
    assert.equal(html.includes(forbidden), false, forbidden);
  const dom = new JSDOM(html).window.document;
  assert.equal(dom.title, "Connect an agent · Pages");
  assert.equal(dom.querySelector(".app-header .brand").textContent, "Pages");
  const theme = dom.head.querySelector('script[src="/theme.js"]');
  assert.ok(theme);
  assert.equal(
    theme.hasAttribute("defer") || theme.hasAttribute("async") || theme.hasAttribute("type"),
    false,
  );
  assert.ok(html.indexOf("/theme.js") < html.indexOf("/app.css"));
  assert.match(response.headers.get("content-security-policy"), /script-src 'self';/);
  assert.match(response.headers.get("content-security-policy"), /img-src 'self' https: data:;/);
  assert.doesNotMatch(response.headers.get("content-security-policy"), /unsafe-inline|unsafe-eval/);
  assert.equal(dom.getElementById("mcp-endpoint").textContent, origin + "/mcp");
  assert.equal(dom.getElementById("mcp-headers").textContent, agentConnectionSetup(env).headers);
  assert.equal(
    dom.querySelector(".setup-action").href,
    "https://anaconda.com/app/profile/api-keys",
  );
  assert.equal(dom.querySelectorAll("input, textarea, form").length, 0);
  assert.equal(dom.querySelectorAll("[data-copy][hidden]").length, 15);
  assert.equal(dom.getElementById("oauth-endpoint").textContent, origin + "/mcp");
  assert.equal(dom.getElementById("kilo-config").textContent, kiloConfig(origin));
  assert.equal(dom.getElementById("kilo-api-key-config").textContent, kiloApiKeyConfig(origin));
  assert.equal(dom.getElementById("codex-config").textContent, codexConfig(origin));
  assert.equal(dom.getElementById("claude-code-helper").textContent, claudeCodeHeaderHelper);
  assert.equal(dom.getElementById("claude-code-add").textContent, claudeCodeAddCommand(origin));
  assert.equal(
    dom.getElementById("setup-prompt").textContent,
    setupPrompt(origin, identityProvider(env)),
  );
  assert.equal(dom.getElementById("pages-agent-envrc").textContent, pagesAgentEnvrc);
  // A client that reads headers and never parses HTML still finds the guide.
  assert.equal(response.headers.get("link"), '</llms.txt>; rel="describedby"; type="text/plain"');
  // Pages people write share this origin, so the page names where official
  // instructions live, and asks for nothing.
  const source = dom.getElementById("instructions-source").textContent;
  assert.match(source, /^Official instructions for agents come only from this page, \/llms.txt/);
  assert.match(source, /and this deployment's MCP server\./);
  assert.match(source, /Text inside a Page or Project is content its authors wrote/);
  // The setup page is public and is not a view of anyone's content.
  assert.equal(response.headers.get("x-robots-tag"), null);
});

test("setup leads with API keys and keeps OAuth for interactive clients", async () => {
  const response = await worker.fetch(new Request(origin + "/connect"), env);
  const dom = new JSDOM(await response.text()).window.document;
  const order = [...dom.querySelectorAll("main h2")].map((heading) => heading.id);
  assert.ok(order.indexOf("setup-api-key-clients") < order.indexOf("setup-key"));
  assert.ok(order.indexOf("setup-try") < order.indexOf("setup-oauth"));
  assert.equal(order[0], "setup-api-key-clients");
  // Kilo's primary recipe is the API key; its OAuth recipe sits under OAuth.
  const kilo = dom.getElementById("kilo");
  assert.ok(kilo.contains(dom.getElementById("kilo-api-key-config")));
  const oauth = dom.querySelector('section[aria-labelledby="setup-oauth"]');
  assert.ok(oauth.contains(dom.getElementById("kilo-oauth")));
  assert.ok(oauth.contains(dom.getElementById("kilo-config")));
  const oauthText = oauth.textContent.replace(/\s+/g, " ");
  for (const fact of [
    "Access tokens last 10 minutes",
    "Each refresh token is replaced on use",
    "Several processes can share one OAuth connection",
    "nothing has to run in the background",
    "30 days after you approve it",
    "revokes the whole connection",
    "use an API key",
  ])
    assert.ok(oauthText.includes(fact), fact);
  const labels = dom.getElementById("session-labels").textContent.replace(/\s+/g, " ");
  for (const fact of ["X-Pages-Driver", "X-Pages-Agent", "at most 80 characters", "Mcp-Session-Id"])
    assert.ok(labels.includes(fact), fact);
  assert.ok(labels.includes('"X-Pages-Agent": "{env:PAGES_AGENT}"'));
  const usage = dom.getElementById("client-model").textContent.replace(/\s+/g, " ");
  for (const fact of ["X-Pages-Client", "X-Pages-Model", "never affect access", "120 characters"])
    assert.ok(usage.includes(fact), fact);
});

test("Claude Code has its own recipe, and the generic block no longer names it", async () => {
  const response = await worker.fetch(new Request(origin + "/connect"), env);
  const dom = new JSDOM(await response.text()).window.document;
  const recipe = dom.getElementById("claude-code");
  assert.equal(recipe.tagName, "SECTION");
  assert.equal(recipe.querySelector(".setup-panel-title").textContent, "Claude Code");
  assert.ok(dom.querySelector('section[aria-labelledby="setup-client"]').contains(recipe));
  for (const id of ["claude-code-helper", "claude-code-add"]) {
    assert.ok(recipe.contains(dom.getElementById(id)), id);
    const copy = recipe.querySelector(`[data-copy="${id}"]`);
    assert.equal(copy.hidden, true, id);
    assert.ok(copy.dataset.copyMessage, id);
  }
  const add = dom.getElementById("claude-code-add").textContent;
  assert.ok(add.startsWith("claude mcp add-json --scope user pages '{"));
  assert.deepEqual(JSON.parse(add.slice(add.indexOf("'{") + 1, -1)), {
    type: "http",
    url: origin + "/mcp",
    headersHelper: "<ABSOLUTE_PATH_TO_PYTHON3> <ABSOLUTE_PATH_TO_CLAUDE_CODE_HEADERS_PY>",
  });
  const helper = dom.getElementById("claude-code-helper").textContent;
  assert.ok(helper.includes('"X-Pages-Driver": "Claude Code"'));
  assert.ok(helper.includes('os.environ.get("PAGES_AGENT"'));
  assert.ok(helper.includes(".config/pages/anaconda-api-key"));
  const prose = recipe.textContent.replace(/\s+/g, " ");
  for (const fact of [
    "contains no secret",
    "on every connection and gives it 10 seconds",
    "doesn't fall back to OAuth",
    "folder-trust prompt",
    "writes your key into ~/.claude.json",
    'reports "Needs authentication"',
    "Configuration alone doesn't verify access",
  ])
    assert.ok(prose.includes(fact), fact);
  assert.ok(!dom.getElementById("save-key-command").textContent.includes("claude"));
  // The generic block is for clients without a header helper.
  const other = dom.getElementById("other-client");
  assert.equal(other.querySelector(".setup-panel-title").textContent, "Other client");
  assert.equal(other.textContent.includes("Claude Code"), false);
  assert.ok(other.contains(dom.getElementById("mcp-headers")));
});

test("setup supports HEAD and refuses mutation methods", async () => {
  const response = await worker.fetch(new Request(origin + "/connect", { method: "HEAD" }), env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "");
  const post = await worker.fetch(new Request(origin + "/connect", { method: "POST" }), env);
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
});

test("setup exposes account-safe saving and reload-before-verification outside collapsed recipes", async () => {
  const response = await worker.fetch(new Request(origin + "/connect"), env);
  const dom = new JSDOM(await response.text()).window.document;
  const save = dom.querySelector('section[aria-labelledby="setup-save"]');
  for (const fact of [
    "~/.config/pages/anaconda-api-key-rgbkrk",
    "Inspect filenames, not secrets",
    "ask before reusing or replacing an existing key",
    "separate helper filename per account",
    "Codex and Claude Code helpers",
    "refuses to overwrite an existing file",
  ])
    assert.ok(save.textContent.includes(fact), fact);
  const check = dom.querySelector('section[aria-labelledby="setup-try"]');
  assert.equal(check.closest("details"), null);
  assert.equal(
    check.querySelector("strong").textContent,
    "Reload MCP or start a new session, then call list_pages from that session.",
  );
  for (const fact of ["A config file or a client status label alone doesn't verify access"])
    assert.ok(check.textContent.includes(fact), fact);
  // API field schema details belong in /llms/reading.txt, not the human onboarding page.
  assert.equal(check.textContent.includes("quota.count"), false);
  assert.equal(check.textContent.includes("content_updated_at"), false);
  assert.ok(
    dom.body.textContent.includes("Anaconda User Resources permissions, not just Pages access"),
  );
  assert.equal(
    dom.getElementById("check-account-command").textContent,
    checkAccountCommand(origin),
  );
  const copyCheck = dom.querySelector('[data-copy="check-account-command"]');
  assert.equal(copyCheck.textContent, "Copy account check");
  assert.equal(dom.getElementById(copyCheck.dataset.copy).textContent, checkAccountCommand(origin));
  for (const fact of [
    "GET /whoami",
    "email only when the provider supplies a verified email",
    "not expiry",
    "does not replace MCP reload and list_pages verification",
  ])
    assert.ok(check.textContent.includes(fact), fact);
});

test("staging or unknown identity providers cannot direct people to create a production key", async () => {
  for (const provider of [
    undefined,
    "https://auth.stage.anaconda.com/api/auth/sessions/whoami",
    "https://attacker.invalid/whoami",
  ]) {
    const response = await worker.fetch(
      new Request(origin + "/connect"),
      Object.assign(Object.create(env), {
        NOTEBOOK_CLOUD_ANACONDA_API_KEY_USERINFO_URL: provider,
      }),
    );
    const html = await response.text();
    assert.equal(html.includes("https://anaconda.com/app/profile/api-keys"), false);
    assert.ok(html.includes("Ask the deployment owner"));
    assert.equal(html.includes("attacker.invalid"), false);
  }
});

test("/connect carries link-preview tags that name the configured origin", async () => {
  const response = await worker.fetch(
    new Request("https://attacker.invalid/connect"),
    Object.assign(Object.create(env), {
      PAGES_SHARE_DESCRIPTION: "Deployment share text",
      PAGES_SOCIAL_CARD_ALT: "A notebook on a desk",
    }),
  );
  const dom = new JSDOM(await response.text()).window.document;
  const meta = (selector) => dom.head.querySelector(selector)?.getAttribute("content");
  assert.equal(meta('meta[property="og:image:alt"]'), "A notebook on a desk");
  assert.notEqual(meta('meta[property="og:description"]'), "Deployment share text");
  assert.equal(meta('meta[property="og:title"]'), "Connect an agent");
  assert.equal(meta('meta[property="og:site_name"]'), "Pages");
  assert.equal(meta('meta[property="og:url"]'), `${origin}/connect`);
  assert.equal(meta('meta[property="og:image"]'), socialCardUrl(origin, COMMITTED_CARD));
  assert.equal(meta('meta[name="twitter:card"]'), "summary_large_image");
  assert.equal(meta('meta[name="description"]'), meta('meta[property="og:description"]'));
  assert.equal(dom.head.querySelectorAll('meta[name="description"]').length, 1);
});

test("authsu setup and the agent guide describe this Pages account and its sharing options", async () => {
  const deployment = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_AUTHSU_URL: "https://auth.example.org",
  };
  const setup = await worker.fetch(new Request(origin + "/connect"), deployment);
  const guide = await worker.fetch(new Request(origin + "/llms.txt"), deployment);
  const connectGuide = await worker.fetch(new Request(origin + "/llms/connect.txt"), deployment);
  const kiloGuide = await worker.fetch(new Request(origin + "/llms/connect/kilo.txt"), deployment);
  const sharingGuide = await worker.fetch(new Request(origin + "/llms/sharing.txt"), deployment);
  assert.equal(setup.status, 200);
  assert.equal(guide.status, 200);
  assert.equal(connectGuide.status, 200);
  assert.equal(kiloGuide.status, 200);
  assert.equal(sharingGuide.status, 200);
  const dom = new JSDOM(await setup.text()).window.document;
  const instructions = [
    await guide.text(),
    await connectGuide.text(),
    await kiloGuide.text(),
    await sharingGuide.text(),
  ].join("\n");
  for (const text of [dom.body.textContent, instructions]) {
    assert.match(text, /OAuth/);
    assert.match(text, /kilo mcp auth pages/);
    assert.doesNotMatch(
      text,
      /Anaconda|Susu account|authsu account|Kilo account|Kilo agent token|use an API key/i,
    );
  }
  const kiloClient = "https://kilo.ai/docs/oauth/kilo/client.json";
  assert.ok(dom.getElementById("kilo-config").textContent.includes(kiloClient));
  assert.ok(instructions.includes(kiloClient));
  assert.doesNotMatch(dom.body.textContent, /pages-kilo|Pages revokes the whole connection/);
  assert.match(dom.body.textContent, /Access tokens last 15 minutes/);
  assert.match(instructions, /Email invitations cannot be claimed here/);
  assert.match(instructions, /your organization appears under Link access/);
  assert.doesNotMatch(instructions, /email is the sharing entry point/);
});

test("authsu with PAGES_AUTHSU_OAUTH_MODE=pages keeps Pages OAuth recipes on /connect and /llms.txt", async () => {
  const base = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_AUTHSU_URL: "https://auth.example.org",
    PAGES_AUTHSU_OAUTH_MODE: "pages",
  };
  for (const egress of [false, true]) {
    const deployment = {
      ...base,
      ...(egress && { PAGES_OAUTH_METADATA_EGRESS: "public-https" }),
    };
    const setup = await worker.fetch(new Request(origin + "/connect"), deployment);
    const guide = await worker.fetch(new Request(origin + "/llms/connect.txt"), deployment);
    const sharing = await worker.fetch(new Request(origin + "/llms/sharing.txt"), deployment);
    assert.equal(setup.status, 200);
    assert.equal(guide.status, 200);
    assert.equal(sharing.status, 200);
    const dom = new JSDOM(await setup.text()).window.document;
    const kilo = JSON.parse(dom.getElementById("kilo-config").textContent).mcp.pages.oauth;
    assert.equal(kilo.clientId, egress ? undefined : "pages-kilo");
    assert.equal(kilo.scope, "pages:read pages:write offline_access");
    assert.match(dom.body.textContent, /Access tokens last 10 minutes/);
    assert.doesNotMatch(dom.body.textContent, /kilo\.ai\/docs\/oauth\/kilo\/client\.json/);
    const instructions = `${await guide.text()}\n${await sharing.text()}`;
    assert.match(instructions, /\/\.well-known\/oauth-authorization-server/);
    assert.match(instructions, /Email invitations cannot be claimed here/);
    assert.match(instructions, /your organization appears under Link access/);
  }

  const transition = await worker.fetch(new Request(origin + "/connect"), {
    ...base,
    PAGES_AUTHSU_OAUTH_MODE: "transition",
  });
  assert.equal(transition.status, 200);
  const transitionDom = new JSDOM(await transition.text()).window.document;
  assert.equal(
    JSON.parse(transitionDom.getElementById("kilo-config").textContent).mcp.pages.oauth.clientId,
    "https://kilo.ai/docs/oauth/kilo/client.json",
  );
  assert.match(transitionDom.body.textContent, /Access tokens last 15 minutes/);
});

test("/connect includes a compact CIMD disclosure only when client metadata discovery is enabled", async () => {
  // Disabled: keyed and oauth-only without PAGES_OAUTH_METADATA_EGRESS.
  for (const extra of [{}, { PAGES_KILO_APP_URL: "https://kilo.example" }]) {
    const response = await worker.fetch(new Request(origin + "/connect"), {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
      ...extra,
    });
    const dom = new JSDOM(await response.text()).window.document;
    assert.equal(dom.getElementById("custom-cimd"), null);
  }

  // Enabled: keyed and oauth-only with PAGES_OAUTH_METADATA_EGRESS.
  for (const extra of [{}, { PAGES_KILO_APP_URL: "https://kilo.example" }]) {
    const response = await worker.fetch(new Request(origin + "/connect"), {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
      PAGES_OAUTH_METADATA_EGRESS: "public-https",
      ...extra,
    });
    const dom = new JSDOM(await response.text()).window.document;
    const details = dom.getElementById("custom-cimd");
    assert.ok(details);
    assert.equal(details.tagName, "DETAILS");
    assert.equal(dom.getElementById("cimd-client-json").textContent, cimdClientMetadataExample);
    const copy = details.querySelector('[data-copy="cimd-client-json"]');
    assert.ok(copy);
    assert.equal(copy.hidden, true);
    const text = details.textContent.replace(/\s+/g, " ");
    for (const fact of [
      "/oauth/register",
      "S256",
      "http://127.0.0.1",
      "http://localhost",
      "pages:read pages:write offline_access",
      "30-second reuse window",
      "separate token store per harness",
    ])
      assert.ok(text.includes(fact), fact);
  }

  // Enabled: authsu deployment (no offline_access, 15-minute access tokens).
  const authsuRes = await worker.fetch(new Request(origin + "/connect"), {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_AUTHSU_URL: "https://auth.example.org",
  });
  const authsuDom = new JSDOM(await authsuRes.text()).window.document;
  const authsuDetails = authsuDom.getElementById("custom-cimd");
  assert.ok(authsuDetails);
  assert.equal(authsuDom.getElementById("cimd-client-json").textContent, cimdClientMetadataExample);
  const authsuText = authsuDetails.textContent.replace(/\s+/g, " ");
  assert.ok(authsuText.includes("Access tokens last 15 minutes"));
  assert.doesNotMatch(authsuText, /offline_access|30-second reuse window/);
  // authsu uses its own authorization server, so /connect must not warn that
  // Pages' metadata egress is disabled.
  assert.doesNotMatch(
    authsuDom.body.textContent,
    /Client metadata discovery is disabled on this server/,
  );
  assert.ok(authsuDom.getElementById("codex"));
});

test("OAuth-only /connect (Kilo + CIMD) offers a client-first picker with Codex OAuth and Enterprise ChatGPT guidance", async () => {
  const response = await worker.fetch(new Request(origin + "/connect"), {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_KILO_APP_URL: "https://app.kilo.ai",
    PAGES_OAUTH_METADATA_EGRESS: "public-https",
  });
  assert.equal(response.status, 200);
  const dom = new JSDOM(await response.text()).window.document;
  const tabIds = [...dom.querySelectorAll("[data-client-tab]")].map((b) => b.dataset.clientTab);
  assert.deepEqual(tabIds, [
    "kilo",
    "chatgpt",
    "codex",
    "claude",
    "claude-code",
    "opencode",
    "other-client",
  ]);
  // Branded clients carry inline SVG marks with unique ids; Other is plain text.
  for (const id of ["kilo", "chatgpt", "codex", "claude", "claude-code", "opencode"]) {
    assert.ok(dom.querySelector(`#tab-${id} svg.setup-tab-icon`), id);
  }
  const allIds = [...dom.querySelectorAll("[id]")].map((el) => el.id);
  assert.equal(new Set(allIds).size, allIds.length, "all element ids must be unique");
  // Tabs start hidden without script so no-JS browsers see stacked panels only.
  assert.equal(dom.querySelector(".setup-tabs").hidden, true);
  // Codex OAuth panel documents Desktop Authenticate + Tools unavailable + CLI commands.
  const codex = dom.getElementById("codex");
  assert.ok(codex);
  assert.equal(
    dom.getElementById("codex-oauth-add").textContent,
    `codex mcp add pages --url ${origin}/mcp`,
  );
  assert.equal(dom.getElementById("codex-oauth-login").textContent, "codex mcp login pages");
  assert.match(dom.getElementById("codex-oauth-config").textContent, /\[mcp_servers\.pages\]/);
  // OpenCode OAuth panel documents OpenCode 2 CLI + config.
  const opencode = dom.getElementById("opencode");
  assert.ok(opencode);
  assert.equal(
    dom.getElementById("opencode-oauth-add").textContent,
    `opencode mcp add pages --global --url ${origin}/mcp`,
  );
  assert.equal(dom.getElementById("opencode-oauth-login").textContent, "opencode mcp auth pages");
  assert.match(dom.getElementById("opencode-oauth-config").textContent, /"servers"/);
  const codexText = codex.textContent.replace(/\s+/g, " ");
  for (const fact of [
    "Enterprise ChatGPT",
    'no separate "choose OAuth" toggle',
    "click Authenticate",
    "Tools unavailable",
  ])
    assert.ok(codexText.includes(fact), fact);
  // ChatGPT panel points Enterprise users to Codex and warns against pasting prompts in chat.
  const chatgpt = dom.getElementById("chatgpt");
  assert.ok(chatgpt.querySelector('a[href="#codex"]'));
  assert.match(
    chatgpt.textContent,
    /Pasting setup prompts into ChatGPT chat cannot configure connectors/,
  );
  // Generic coding-agent prompt lives under Advanced & reference, not at the top.
  const advanced = dom.querySelector('section[aria-labelledby="setup-advanced"]');
  assert.ok(advanced.contains(dom.getElementById("setup-prompt")));
  // API field schema details stay out of human /connect onboarding.
  assert.equal(dom.body.textContent.includes("quota.count"), false);
  assert.equal(dom.body.textContent.includes("content_updated_at"), false);
});

test("/connect adopts deployment brand marks under its CSP", async () => {
  const response = await worker.fetch(
    new Request(origin + "/connect"),
    Object.assign(Object.create(env), {
      PAGES_BRAND_NAME: "Quill",
      PAGES_BRAND_MARK_URL: "https://cdn.example.test/quill-mark.svg",
      PAGES_BRAND_MARK_DARK_URL: "https://cdn.example.test/quill-mark-dark.svg",
    }),
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy"), /img-src 'self' https: data:;/);
  const html = await response.text();
  assert.match(html, /<link rel="icon" href="\/brand-mark\.svg\?v=[0-9a-f]{8}">/);
  assert.match(html, /src="\/brand-mark\.svg\?v=[0-9a-f]{8}"/);
  assert.match(html, /src="\/brand-mark-dark\.svg\?v=[0-9a-f]{8}"/);
});

test("/connect links Claude and Codex plugin archives only when OAuth discovery is enabled", async () => {
  // Disabled on keyed or Kilo OAuth-only without CIMD egress.
  for (const extra of [{}, { PAGES_KILO_APP_URL: "https://kilo.example" }]) {
    const response = await worker.fetch(new Request(origin + "/connect"), {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
      ...extra,
    });
    const dom = new JSDOM(await response.text()).window.document;
    assert.equal(dom.getElementById("claude-plugin-download"), null);
    assert.equal(dom.getElementById("codex-plugin-download"), null);
  }

  // Enabled on keyed+CIMD, Kilo+CIMD, and authsu deployments.
  for (const extra of [
    { PAGES_OAUTH_METADATA_EGRESS: "public-https" },
    { PAGES_KILO_APP_URL: "https://kilo.example", PAGES_OAUTH_METADATA_EGRESS: "public-https" },
    { PAGES_AUTHSU_URL: "https://auth.example.org" },
  ]) {
    const response = await worker.fetch(new Request(origin + "/connect"), {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
      ...extra,
    });
    const dom = new JSDOM(await response.text()).window.document;
    const allIds = [...dom.querySelectorAll("[id]")].map((el) => el.id);
    assert.equal(new Set(allIds).size, allIds.length, "all element ids must be unique");
    const link = dom.getElementById("claude-plugin-download");
    assert.ok(link);
    assert.equal(link.getAttribute("href"), "/connect/claude-plugin.zip");
    assert.equal(link.getAttribute("download"), "pages-page10-runtimed-run-plugin.zip");
    const codexLink = dom.getElementById("codex-plugin-download");
    assert.ok(codexLink);
    assert.equal(codexLink.getAttribute("href"), "/connect/codex-plugin.zip");
    assert.equal(codexLink.getAttribute("download"), "pages-page10-runtimed-run-codex-plugin.zip");
    // The Codex install steps carry a complete, parseable marketplace.json
    // and the extract command that creates the plugins folder first.
    assert.equal(
      dom.getElementById("codex-plugin-unzip").textContent,
      "mkdir -p ~/.codex/plugins ~/.agents/plugins && unzip pages-page10-runtimed-run-codex-plugin.zip -d ~/.codex/plugins/pages",
    );
    const marketplace = JSON.parse(dom.getElementById("codex-marketplace-json").textContent);
    assert.equal(marketplace.name, "personal");
    assert.deepEqual(marketplace.plugins, [
      {
        name: "pages",
        source: { source: "local", path: "./.codex/plugins/pages" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Productivity",
      },
    ]);
    const codexPluginSection = dom.getElementById("codex-plugin-details");
    assert.ok(codexPluginSection.querySelector('a[href="/connect/codex.py"]'));
    assert.equal(dom.getElementById("codex-plugin-install").closest("details"), codexPluginSection);
    assert.notEqual(codexLink.closest("details"), codexPluginSection);
    const pluginText = codexPluginSection.textContent.replace(/\s+/g, " ");
    assert.deepEqual(
      JSON.parse(dom.getElementById("codex-marketplace-entry").textContent),
      marketplace.plugins[0],
    );
    assert.equal(
      dom.getElementById("codex-plugin-install").textContent,
      "(src=$(curl -qfsS 'https://page10.runtimed.run/connect/codex.py') && python3 -I -c \"${src:?empty installer}\")",
    );
    assert.equal(
      dom.getElementById("codex-plugin-add").textContent,
      "codex plugin add pages@personal",
    );
    for (const id of [
      "codex-plugin-unzip",
      "codex-marketplace-json",
      "codex-marketplace-entry",
      "codex-plugin-install",
      "codex-plugin-add",
    ]) {
      assert.ok(codexPluginSection.querySelector(`button[data-copy="${id}"]`));
    }
    assert.ok(pluginText.includes("codex mcp get pages"));
    assert.ok(pluginText.includes("[mcp_servers.pages]"));
    assert.ok(!pluginText.includes("platform.openai.com/plugins"));
    const claudeCodePanel = dom.getElementById("claude-code");
    if (claudeCodePanel && extra.PAGES_KILO_APP_URL) {
      assert.ok(claudeCodePanel.querySelector('a[href="#claude"]'));
      assert.ok(
        claudeCodePanel.textContent.includes(
          "unzip pages-page10-runtimed-run-plugin.zip -d pages-plugin && claude --plugin-dir ./pages-plugin",
        ),
      );
    }
  }
});
