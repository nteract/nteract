import { identityProvider } from "./identity-provider.ts";
import {
  KILO_DIRECTORY_URLS,
  PLUGIN_LICENSE_TEXT,
  hostSlug,
  pagesSkillMarkdown,
  pluginAuthsuOAuth,
  pluginDataMarkdown,
  pluginOAuthEnabled,
  type PluginEnvironment,
} from "./plugin-shared.ts";
import { BRAND_MARK_DARK_SVG, BRAND_MARK_SVG } from "./shared/brand-mark.ts";
import { PRODUCT_NAME } from "./shared/product.ts";
import { pagesPublicOrigin } from "./shared/public-origin.ts";
import { createZip, type ZipEntry } from "./shared/zip.ts";
import { DESCRIBED_BY } from "./worker/agent-shell.ts";
import { resolveDeploymentBrand } from "./worker/deployment-brand.ts";

export const CODEX_PLUGIN_PATH = "/connect/codex-plugin.zip";
export const CODEX_PLUGIN_VERSION = "0.2.0";

/** Agent Plugins version of the archive. The spec requires mcp.json to declare
 * the same version as plugin.json, and per-server `extensions` (which carry
 * the `com.openai` auth block) first appear in the 1.1.0 MCP schema. */
export const AGENT_PLUGINS_VERSION = "1.1.0";
const AGENT_PLUGIN_SCHEMA = `https://agent-plugins.org/schemas/${AGENT_PLUGINS_VERSION}/plugin.schema.json`;
const AGENT_MCP_SCHEMA = `https://agent-plugins.org/schemas/${AGENT_PLUGINS_VERSION}/mcp.schema.json`;
const OPENAI_SHORT_DESCRIPTION = "Shared docs for people and AI";

/** Personal Codex marketplace file and the plugin folder its entry points at.
 * Codex resolves `source.path` against the marketplace root (`~`). */
export const CODEX_MARKETPLACE_FILE = "~/.agents/plugins/marketplace.json";
export const CODEX_PLUGIN_DIR = "~/.codex/plugins/pages";
export const CODEX_MARKETPLACE_NAME = "personal";

/** Codex and ChatGPT plugins connect to Pages over OAuth with CIMD (or authsu),
 * so the same discovery gate as the Claude plugin applies. */
export function codexPluginEnabled(env: PluginEnvironment): boolean {
  return pluginOAuthEnabled(env);
}

export function codexPluginFilename(origin: string): string {
  return `pages-${hostSlug(origin)}-codex-plugin.zip`;
}

/** Shell command that extracts the archive where the marketplace entry points. */
export function codexPluginUnzipCommand(origin: string): string {
  return `mkdir -p ~/.codex/plugins && unzip ${codexPluginFilename(origin)} -d ${CODEX_PLUGIN_DIR}`;
}

/** A complete personal `marketplace.json` with the Pages entry. When the file
 * already exists, the `plugins[0]` object is what gets added to its `plugins`.
 * Field set and values follow OpenAI's marketplace metadata docs. */
export function codexMarketplaceJson(): string {
  return (
    JSON.stringify(
      {
        name: CODEX_MARKETPLACE_NAME,
        interface: { displayName: "Personal" },
        plugins: [
          {
            name: "pages",
            source: { source: "local", path: "./.codex/plugins/pages" },
            policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
            category: "Productivity",
          },
        ],
      },
      null,
      2,
    ) + "\n"
  );
}

function codexPluginManifest(
  origin: string,
  displayName: string,
  hasBundledIcons: boolean,
  isKiloDeployment: boolean,
) {
  const host = new URL(origin).host;
  const https = origin.startsWith("https://");
  return {
    $schema: AGENT_PLUGIN_SCHEMA,
    name: "pages",
    version: CODEX_PLUGIN_VERSION,
    description: `Read, edit, and comment on ${displayName} (${host}) over its hosted MCP server.`,
    author: {
      name: "nteract",
      url: "https://github.com/nteract/nteract",
    },
    homepage: `${origin}/connect`,
    repository: "https://github.com/nteract/nteract",
    license: "BSD-3-Clause",
    keywords: ["pages", "documents", "mcp", "nteract"],
    extensions: {
      "com.openai": {
        interface: {
          displayName: displayName.slice(0, 30),
          shortDescription: OPENAI_SHORT_DESCRIPTION,
          longDescription: `Connects Codex and ChatGPT to ${displayName} (${host}) with its remote Streamable HTTP MCP server and workflow skill for reading, editing, and commenting on shared Pages and Projects.`,
          developerName: "nteract",
          category: "Productivity",
          capabilities: ["Read Pages", "Edit Pages", "Comment on Pages"],
          ...(https ? { websiteURL: `${origin}/connect` } : {}),
          ...(isKiloDeployment
            ? {
                supportURL: KILO_DIRECTORY_URLS.supportUrl,
                privacyPolicyURL: KILO_DIRECTORY_URLS.privacyPolicyUrl,
                termsOfServiceURL: KILO_DIRECTORY_URLS.termsOfServiceUrl,
              }
            : {}),
          defaultPrompt: [
            "List my Pages.",
            "Read a Page and summarize its key points.",
            "Create a new Page with notes from this repository.",
          ],
          brandColor: "#1B1D23",
          brandColorDark: "#A1A8B8",
          ...(hasBundledIcons
            ? {
                composerIcon: "./assets/logo.svg",
                composerIconDark: "./assets/logo-dark.svg",
                logo: "./assets/logo.svg",
                logoDark: "./assets/logo-dark.svg",
              }
            : {}),
        },
      },
    },
  };
}

function codexMcpConfig(origin: string, authsuOAuth: boolean) {
  // OpenAI's public directory submission requires an explicit HTTPS OAuth
  // block, which only Pages-hosted CIMD OAuth can state. On authsu deployments
  // the endpoints are discovered from the authsu issuer, so the block is
  // omitted and the archive is for sideloading only, not for that directory.
  // Non-HTTPS loopback dev omits it too; Codex discovers OAuth from
  // /.well-known in both cases.
  const explicitCimdAuth =
    !authsuOAuth && origin.startsWith("https://")
      ? {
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
        }
      : {};
  return {
    $schema: AGENT_MCP_SCHEMA,
    mcpServers: {
      pages: {
        type: "streamable-http",
        url: `${origin}/mcp`,
        ...explicitCimdAuth,
      },
    },
  };
}

function codexSkillMarkdown(origin: string, displayName: string): string {
  return pagesSkillMarkdown(
    origin,
    displayName,
    `   - In **Codex CLI**, run \`codex mcp login pages\` and approve access in your browser.
   - In **ChatGPT** or the **Codex desktop app**, open the installed **${displayName}** plugin, connect \`pages\`, and approve access in your browser.
`,
  );
}

function codexReadmeMarkdown(origin: string, displayName: string, authsuOAuth: boolean): string {
  const host = new URL(origin).host;
  const filename = codexPluginFilename(origin);
  const uploadSection = authsuOAuth
    ? ""
    : `## Upload to OpenAI (optional)

The local install above is all you need. To distribute the package through your ChatGPT workspace or OpenAI's plugin directory instead, upload \`${filename}\` at https://platform.openai.com/plugins under **Upload new or existing plugin**.

`;
  return `# ${displayName} plugin for Codex & ChatGPT (${host})

Portable Agent Plugins ${AGENT_PLUGINS_VERSION} package that connects Codex (CLI, desktop app, VS Code) and ChatGPT to the ${displayName} deployment at ${origin} with its remote Streamable HTTP MCP server and workflow skill for reading, editing, and commenting on shared Pages and Projects.

## Install locally (Codex CLI & desktop app)

Extract the plugin into your personal Codex plugins folder:

\`\`\`sh
${codexPluginUnzipCommand(origin)}
\`\`\`

Register it in your personal marketplace, \`${CODEX_MARKETPLACE_FILE}\`. If that file doesn't exist, create it with this content:

\`\`\`json
${codexMarketplaceJson().trimEnd()}
\`\`\`

If the file already exists, keep its top-level \`name\` and add the \`pages\` object to its \`plugins\` array.

Restart the ChatGPT / Codex desktop app, open the Plugins Directory, choose the **Personal** marketplace (or your existing one), install **${displayName}**, and approve the OAuth sign-in in your browser. In Codex CLI, run \`codex mcp login pages\` if a Pages tool reports an auth error.

### MCP server only

\`codex mcp add pages --url ${origin}/mcp && codex mcp login pages\` registers the bare MCP server in \`~/.codex/config.toml\`, without this plugin or its skill. Use it instead of the plugin, not alongside it.

${uploadSection}${pluginDataMarkdown(origin)}`;
}

export function codexPluginFiles(env: PluginEnvironment): ZipEntry[] {
  const origin = pagesPublicOrigin(env);
  const brand = resolveDeploymentBrand(env);
  const displayName = brand.name ?? PRODUCT_NAME;
  const hasBundledIcons = brand.markUrl === null;
  const isKiloDeployment = identityProvider(env).id === "kilo";
  const authsuOAuth = pluginAuthsuOAuth(env);
  const entries: ZipEntry[] = [
    {
      path: "plugin.json",
      content:
        JSON.stringify(
          codexPluginManifest(origin, displayName, hasBundledIcons, isKiloDeployment),
          null,
          2,
        ) + "\n",
    },
    {
      path: "mcp.json",
      content: JSON.stringify(codexMcpConfig(origin, authsuOAuth), null, 2) + "\n",
    },
    {
      path: "skills/pages/SKILL.md",
      content: codexSkillMarkdown(origin, displayName),
    },
    {
      path: "README.md",
      content: codexReadmeMarkdown(origin, displayName, authsuOAuth),
    },
    {
      path: "LICENSE",
      content: PLUGIN_LICENSE_TEXT,
    },
  ];
  if (hasBundledIcons) {
    entries.push(
      { path: "assets/logo.svg", content: BRAND_MARK_SVG },
      { path: "assets/logo-dark.svg", content: BRAND_MARK_DARK_SVG },
    );
  }
  return entries;
}

export function codexPluginArchive(env: PluginEnvironment) {
  const origin = pagesPublicOrigin(env);
  const files = codexPluginFiles(env);
  return {
    origin,
    filename: codexPluginFilename(origin),
    files,
    bytes: createZip(files),
  };
}

export function codexPluginResponse(request: Request, env: PluginEnvironment): Response {
  if (!["GET", "HEAD"].includes(request.method)) {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (!codexPluginEnabled(env)) {
    return new Response("Codex plugin download requires OAuth client metadata discovery.\n", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const { filename, bytes } = codexPluginArchive(env);
  return new Response(request.method === "HEAD" ? null : bytes, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      Link: DESCRIBED_BY,
    },
  });
}
