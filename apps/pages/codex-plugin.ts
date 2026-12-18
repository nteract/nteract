import {
  CODEX_INSTALLER_PATH,
  codexInstallCommand,
  codexInstallerScript,
} from "./codex-installer.ts";
import { identityProvider } from "./identity-provider.ts";
import {
  KILO_DIRECTORY_URLS,
  PLUGIN_LICENSE_TEXT,
  hostSlug,
  pagesSkillMarkdown,
  pluginDataMarkdown,
  pluginOAuthEnabled,
  type PluginEnvironment,
} from "./plugin-shared.ts";
import { BRAND_MARK_DARK_SVG, BRAND_MARK_SVG } from "./shared/brand-mark.ts";
import { PRODUCT_NAME } from "./shared/product.ts";
import { pagesPublicOrigin } from "./shared/public-origin.ts";
import { createZip } from "./shared/zip.ts";
import { DESCRIBED_BY } from "./worker/agent-shell.ts";
import { resolveDeploymentBrand } from "./worker/deployment-brand.ts";

export const CODEX_PLUGIN_PATH = "/connect/codex-plugin.zip";
export const CODEX_PLUGIN_VERSION = "0.2.1";

// Codex CLI 0.167 rejects 1.1.0 at install time. Keep both files on 1.0.0.
// Its MCP schema disallows per-server extensions, so this local package uses
// OAuth discovery and cannot be submitted as a public directory plugin.
export const AGENT_PLUGINS_VERSION = "1.0.0";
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
  return `mkdir -p ~/.codex/plugins ~/.agents/plugins && unzip ${codexPluginFilename(origin)} -d ${CODEX_PLUGIN_DIR}`;
}

export const CODEX_PLUGIN_INSTALL = `codex plugin add pages@${CODEX_MARKETPLACE_NAME}`;

const pagesEntry = {
  name: "pages",
  source: { source: "local", path: "./.codex/plugins/pages" },
  policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
  category: "Productivity",
};

export function codexMarketplaceJson(part: "file" | "entry" = "file"): string {
  const marketplace = {
    name: CODEX_MARKETPLACE_NAME,
    interface: { displayName: "Personal" },
    plugins: [pagesEntry],
  };
  return JSON.stringify(part === "entry" ? pagesEntry : marketplace, null, 2) + "\n";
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

function codexMcpConfig(origin: string) {
  return {
    $schema: AGENT_MCP_SCHEMA,
    mcpServers: { pages: { type: "streamable-http", url: `${origin}/mcp` } },
  };
}

function codexSkillMarkdown(origin: string, displayName: string): string {
  return pagesSkillMarkdown(
    origin,
    displayName,
    `   - In **Codex CLI**, check that \`codex mcp get pages\` points to \`${origin}/mcp\`. If it points elsewhere, stop and ask the user which deployment to use. Otherwise run \`codex mcp login pages\` and approve access in your browser.
   - In **ChatGPT** or the **Codex desktop app**, open the installed **${displayName}** plugin, connect \`pages\`, and approve access in your browser.
`,
  );
}

/** Shared by the archive README and the hosted Codex guide. */
export function codexPluginInstallMarkdown(origin: string): string {
  return `The local plugin includes the Pages skill and MCP server. Skip the standalone
server setup. An existing \`[mcp_servers.pages]\` entry overrides the plugin's server.

### One-command install

With Codex CLI and Python 3 installed, run this in Bash or Zsh on macOS or Linux.
It adds Pages to your personal marketplace, keeping its name and other plugins,
then starts browser sign-in. [Inspect the installer](${origin}${CODEX_INSTALLER_PATH})
before running code from this deployment.

\`\`\`sh
${codexInstallCommand(origin)}
\`\`\`

### Manual install from the ZIP

Download the Agent Plugins ${AGENT_PLUGINS_VERSION} ZIP from ${origin}${CODEX_PLUGIN_PATH}.
For a reinstall, move the old \`${CODEX_PLUGIN_DIR}\` folder aside first.
Run this from the folder where you saved the ZIP.

\`\`\`sh
${codexPluginUnzipCommand(origin)}
\`\`\`

Create \`${CODEX_MARKETPLACE_FILE}\` with the JSON below. If it already exists,
keep its \`name\` and other plugins. Add only the \`pages\` object to \`plugins\`,
or update the existing entry for this deployment.

\`\`\`json
${codexMarketplaceJson().trimEnd()}
\`\`\`

- **Codex CLI** — Run \`${CODEX_PLUGIN_INSTALL}\`. Replace \`personal\` with your
  marketplace's \`name\` if different. Check that \`codex mcp get pages\` points to
  \`${origin}/mcp\` before running \`codex mcp login pages\`.
- **Desktop** — Restart the app. In the Plugins Directory, choose Personal
  (or your existing marketplace), install the plugin and connect Pages.

Approve access in your browser. Start a new session and ask “List my Pages.”
`;
}

function codexReadmeMarkdown(origin: string, displayName: string): string {
  return `# ${displayName} plugin for Codex (${new URL(origin).host})

## Install locally (Agent Plugins ${AGENT_PLUGINS_VERSION})

${codexPluginInstallMarkdown(origin)}
### MCP server only

To connect without the plugin or its skill, run \`codex mcp add pages --url ${origin}/mcp\`. If prompted, approve access in your browser. If the browser doesn't open, run \`codex mcp login pages\`.

${pluginDataMarkdown(origin)}`;
}

export function codexPluginFiles(env: PluginEnvironment) {
  const origin = pagesPublicOrigin(env);
  const brand = resolveDeploymentBrand(env);
  const displayName = brand.name ?? PRODUCT_NAME;
  const hasBundledIcons = brand.markUrl === null;
  const isKiloDeployment = identityProvider(env).id === "kilo";
  const entries = [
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
      content: JSON.stringify(codexMcpConfig(origin), null, 2) + "\n",
    },
    {
      path: "skills/pages/SKILL.md",
      content: codexSkillMarkdown(origin, displayName),
    },
    {
      path: "README.md",
      content: codexReadmeMarkdown(origin, displayName),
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
  if (new URL(request.url).pathname === CODEX_INSTALLER_PATH) {
    return new Response(
      request.method === "HEAD"
        ? null
        : codexInstallerScript(codexPluginFiles(env), codexMarketplaceJson()),
      {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'",
          "Referrer-Policy": "same-origin",
        },
      },
    );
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
