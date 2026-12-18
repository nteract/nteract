import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { claudePluginArchive } from "../claude-plugin.ts";
import {
  CODEX_PLUGIN_PATH,
  CODEX_PLUGIN_VERSION,
  codexMarketplaceJson,
  codexPluginArchive,
  codexPluginEnabled,
  codexPluginFilename,
  codexPluginResponse,
} from "../codex-plugin.ts";
import { NONCE_MAX_LENGTH, NONCE_MIN_LENGTH } from "../model/nonce.ts";
import { BRAND_MARK_DARK_SVG, BRAND_MARK_SVG } from "../shared/brand-mark.ts";
import worker from "../worker/gateway.ts";

function unzipEntries(bytes) {
  const script = `
import io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()), "r") as zf:
    bad = zf.testzip()
    assert bad is None, f"CRC mismatch on {bad}"
    print(json.dumps({name: zf.read(name).decode("utf-8") for name in zf.namelist()}))
`;
  const stdout = execFileSync("python3", ["-c", script], { input: Buffer.from(bytes) });
  return JSON.parse(stdout.toString("utf8"));
}

const origin = "https://pages-dev.kiloapps.io";

// Returns the parsed body of every ```json fence in a Markdown document.
function jsonFences(markdown) {
  return [...markdown.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => JSON.parse(match[1]));
}

// The marketplace entry fields OpenAI's marketplace docs require on every plugin entry.
function assertPagesMarketplace(marketplace) {
  assert.equal(typeof marketplace.name, "string");
  assert.ok(marketplace.name.length > 0);
  assert.equal(marketplace.plugins.length, 1);
  assert.deepEqual(marketplace.plugins[0], {
    name: "pages",
    source: { source: "local", path: "./.codex/plugins/pages" },
    policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
    category: "Productivity",
  });
}

const cimdEnv = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  PAGES_OAUTH_METADATA_EGRESS: "public-https",
};

const authsuEnv = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://draft.quill.pub",
  PAGES_AUTHSU_URL: "https://auth.quill.pub",
};

test("codexPluginEnabled follows CIMD and authsu OAuth availability", () => {
  assert.equal(codexPluginEnabled({ NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin }), false);
  assert.equal(codexPluginEnabled(cimdEnv), true);
  assert.equal(codexPluginEnabled(authsuEnv), true);
});

test("codexPluginArchive emits valid Agent Plugins 1.1.0 manifest, mcp.json, skill, LICENSE, and light/dark SVGs", () => {
  const { filename, bytes } = codexPluginArchive(cimdEnv);
  assert.equal(filename, "pages-pages-dev-kiloapps-io-codex-plugin.zip");

  const entries = unzipEntries(bytes);
  assert.deepEqual(Object.keys(entries), [
    "plugin.json",
    "mcp.json",
    "skills/pages/SKILL.md",
    "README.md",
    "LICENSE",
    "assets/logo.svg",
    "assets/logo-dark.svg",
  ]);
  assert.equal(
    entries["LICENSE"],
    readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8"),
  );
  assert.equal(entries["assets/logo.svg"], BRAND_MARK_SVG);
  assert.equal(entries["assets/logo-dark.svg"], BRAND_MARK_DARK_SVG);

  const manifest = JSON.parse(entries["plugin.json"]);
  assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json");
  assert.equal(manifest.name, "pages");
  assert.equal(manifest.version, CODEX_PLUGIN_VERSION);
  assert.equal(manifest.homepage, `${origin}/connect`);
  assert.equal(manifest.license, "BSD-3-Clause");

  const iface = manifest.extensions["com.openai"].interface;
  assert.equal(iface.displayName, "Pages");
  assert.ok(iface.displayName.length <= 30);
  assert.ok(iface.shortDescription.length <= 30);
  assert.equal(iface.websiteURL, `${origin}/connect`);
  assert.equal(iface.composerIcon, "./assets/logo.svg");
  assert.equal(iface.composerIconDark, "./assets/logo-dark.svg");
  assert.equal(iface.logo, "./assets/logo.svg");
  assert.equal(iface.logoDark, "./assets/logo-dark.svg");
  assert.equal(iface.brandColor, "#1B1D23");
  assert.equal(iface.brandColorDark, "#A1A8B8");
  assert.equal("supportURL" in iface, false);
  assert.equal("privacyPolicyURL" in iface, false);
  assert.equal("termsOfServiceURL" in iface, false);

  const mcp = JSON.parse(entries["mcp.json"]);
  assert.deepEqual(mcp, {
    $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
    mcpServers: {
      pages: {
        type: "streamable-http",
        url: `${origin}/mcp`,
        extensions: {
          "com.openai": {
            auth: {
              type: "oauth",
              authorizationUrl: `${origin}/oauth/authorize`,
              tokenUrl: `${origin}/oauth/token`,
              client: { mode: "cimd" },
              baseScopes: ["pages:read", "pages:write"],
            },
          },
        },
      },
    },
  });

  const skill = entries["skills/pages/SKILL.md"];
  assert.ok(skill.includes(`Deployment: ${origin}`));
  assert.ok(skill.includes("codex mcp login pages"));
  assert.ok(skill.includes(`${NONCE_MIN_LENGTH}–${NONCE_MAX_LENGTH} non-control characters`));

  const readme = entries["README.md"];
  assert.ok(
    readme.includes(`mkdir -p ~/.codex/plugins && unzip ${filename} -d ~/.codex/plugins/pages`),
  );
  assert.ok(readme.includes("Agent Plugins 1.1.0 package"));
  const [marketplace] = jsonFences(readme);
  assertPagesMarketplace(marketplace);
  assert.deepEqual(marketplace, JSON.parse(codexMarketplaceJson()));
  assert.match(
    readme,
    /If the file already exists, keep its top-level `name` and add the `pages` object to its `plugins` array/,
  );
  // The bare `codex mcp add` route is labeled as MCP-only, not as a way to load the plugin.
  assert.match(
    readme,
    /### MCP server only\n\n`codex mcp add pages --url https:\/\/pages-dev\.kiloapps\.io\/mcp && codex mcp login pages` registers the bare MCP server/,
  );
  assert.match(readme, /without this plugin or its skill/);
  assert.match(readme, /## Upload to OpenAI \(optional\)/);
  assert.ok(readme.includes("platform.openai.com/plugins"));
});

test("authsu archives are for sideloading and carry no OpenAI upload step", () => {
  const { files } = codexPluginArchive(authsuEnv);
  const readme = files.find((file) => file.path === "README.md").content;
  assertPagesMarketplace(jsonFences(readme)[0]);
  assert.ok(!readme.includes("platform.openai.com"));
  assert.doesNotMatch(readme, /Upload to OpenAI/);
});

test("Claude and Codex archives share one skill body apart from the sign-in steps", () => {
  const skillOf = (files) => files.find((file) => file.path === "skills/pages/SKILL.md").content;
  const readmeOf = (files) => files.find((file) => file.path === "README.md").content;
  const codex = codexPluginArchive(cimdEnv).files;
  const claude = claudePluginArchive(cimdEnv).files;
  const codexSkill = skillOf(codex);
  const claudeSkill = skillOf(claude);
  // Everything outside step 1's client bullets is identical.
  const shared = (skill) =>
    skill.replace(/(1\. If a Pages tool fails with an auth error:\n)(?: {3}- .*\n)+/, "$1");
  assert.equal(shared(codexSkill), shared(claudeSkill));
  assert.ok(codexSkill.includes("codex mcp login pages"));
  assert.ok(!codexSkill.includes("/mcp`, choose"));
  assert.ok(claudeSkill.includes("Customize → Plugins"));
  assert.ok(!claudeSkill.includes("codex mcp login"));
  for (const skill of [codexSkill, claudeSkill]) {
    for (const heading of ["## Connect and verify", "## Working with Pages", "## Trust boundary"]) {
      assert.ok(skill.includes(heading), heading);
    }
    // The skill points at the hosted guides instead of restating them.
    assert.ok(skill.includes(`Start at ${origin}/llms.txt`));
    assert.ok(skill.includes("Results carry `url`"));
    assert.ok(skill.includes("Call `list_pages`"));
    assert.ok(!skill.includes("read_page_changes"));
  }
  const dataSection = (readme) => readme.slice(readme.indexOf("## Data"));
  assert.equal(dataSection(readmeOf(codex)), dataSection(readmeOf(claude)));
});

test("codexPluginArchive handles branding, Kilo URLs, authsu discovery, and loopback http", () => {
  const kilo = unzipEntries(
    codexPluginArchive({
      ...cimdEnv,
      PAGES_KILO_APP_URL: "https://app.kilo.ai",
      PAGES_BRAND_NAME: "A Very Long Custom Brand Name That Exceeds Thirty Chars",
      PAGES_BRAND_MARK_URL: "https://cdn.example.test/custom.svg",
    }).bytes,
  );
  assert.equal("assets/logo.svg" in kilo, false);
  assert.equal("assets/logo-dark.svg" in kilo, false);
  const kiloIface = JSON.parse(kilo["plugin.json"]).extensions["com.openai"].interface;
  assert.ok(kiloIface.displayName.length <= 30);
  assert.equal("logo" in kiloIface, false);
  assert.equal("composerIcon" in kiloIface, false);
  assert.equal(kiloIface.supportURL, "https://kilo.ai/support");
  assert.equal(kiloIface.privacyPolicyURL, "https://kilo.ai/privacy");
  assert.equal(kiloIface.termsOfServiceURL, "https://kilo.ai/terms");

  const authsu = unzipEntries(codexPluginArchive(authsuEnv).bytes);
  const authsuMcp = JSON.parse(authsu["mcp.json"]);
  assert.equal("extensions" in authsuMcp.mcpServers.pages, false);

  const loopback = unzipEntries(
    codexPluginArchive({
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "http://127.0.0.1:9894",
      PAGES_OAUTH_METADATA_EGRESS: "public-https",
    }).bytes,
  );
  const loopbackIface = JSON.parse(loopback["plugin.json"]).extensions["com.openai"].interface;
  assert.equal("websiteURL" in loopbackIface, false);
  assert.equal("extensions" in JSON.parse(loopback["mcp.json"]).mcpServers.pages, false);
});

test("codexPluginFilename sanitizes hostnames cleanly", () => {
  assert.equal(
    codexPluginFilename("https://draft.quill.pub"),
    "pages-draft-quill-pub-codex-plugin.zip",
  );
  assert.equal(
    codexPluginFilename("http://127.0.0.1:9894"),
    "pages-127-0-0-1-9894-codex-plugin.zip",
  );
});

test("codexPluginResponse and worker route handle GET, HEAD, disabled deployments, and disallowed methods", async () => {
  const getRes = codexPluginResponse(new Request(origin + CODEX_PLUGIN_PATH), cimdEnv);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("content-type"), "application/zip");
  assert.equal(
    getRes.headers.get("content-disposition"),
    'attachment; filename="pages-pages-dev-kiloapps-io-codex-plugin.zip"',
  );
  const body = new Uint8Array(await getRes.arrayBuffer());
  assert.equal(Number(getRes.headers.get("content-length")), body.byteLength);
  assert.ok(unzipEntries(body)["mcp.json"]);

  const headRes = codexPluginResponse(
    new Request(origin + CODEX_PLUGIN_PATH, { method: "HEAD" }),
    cimdEnv,
  );
  assert.equal(headRes.status, 200);
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);
  assert.equal(Number(headRes.headers.get("content-length")), body.byteLength);

  assert.equal(
    codexPluginResponse(new Request(origin + CODEX_PLUGIN_PATH), {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    }).status,
    404,
  );

  const postRes = codexPluginResponse(
    new Request(origin + CODEX_PLUGIN_PATH, { method: "POST" }),
    cimdEnv,
  );
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get("allow"), "GET, HEAD");

  const workerRes = await worker.fetch(new Request(origin + CODEX_PLUGIN_PATH), cimdEnv);
  assert.equal(workerRes.status, 200);
  assert.equal(
    JSON.parse(unzipEntries(new Uint8Array(await workerRes.arrayBuffer()))["mcp.json"]).mcpServers
      .pages.url,
    `${origin}/mcp`,
  );
});

test("the skill frontmatter survives brand names with YAML syntax", () => {
  for (const name of ["Acme: Docs", "Docs #1 team", 'The "Quill" \\ Docs', "Quill"]) {
    const { files } = codexPluginArchive({ ...cimdEnv, PAGES_BRAND_NAME: name });
    const skill = files.find((file) => file.path === "skills/pages/SKILL.md").content;
    const frontmatter = parseYaml(skill.split("\n---\n")[0].replace(/^---\n/, ""));
    assert.equal(frontmatter.name, "pages");
    assert.ok(frontmatter.description.startsWith(`Work with ${name} — shared documents`));
    assert.ok(
      frontmatter.description.endsWith("a link to a Page on https://pages-dev.kiloapps.io."),
    );
  }
});
