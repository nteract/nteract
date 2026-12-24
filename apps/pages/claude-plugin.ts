import { pagesPluginIconPng } from "./claude-plugin-icon.ts";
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
import { PRODUCT_NAME } from "./shared/product.ts";
import { pagesPublicOrigin } from "./shared/public-origin.ts";
import { createZip, type ZipEntry } from "./shared/zip.ts";
import { DESCRIBED_BY } from "./worker/agent-shell.ts";
import { resolveDeploymentBrand } from "./worker/deployment-brand.ts";

export const CLAUDE_PLUGIN_PATH = "/connect/claude-plugin.zip";
export const CLAUDE_PLUGIN_VERSION = "0.1.4";

/** Claude plugins connect to Pages over OAuth with CIMD, so only deployments
 * that accept client metadata discovery (or delegate OAuth to authsu) serve one. */
export function claudePluginEnabled(env: PluginEnvironment): boolean {
  return pluginOAuthEnabled(env);
}

export function claudePluginFilename(origin: string): string {
  return `pages-${hostSlug(origin)}-plugin.zip`;
}

function pluginManifest(
  origin: string,
  displayName: string,
  hasBundledIcon: boolean,
  isKiloDeployment: boolean,
) {
  const host = new URL(origin).host;
  return {
    name: "pages",
    displayName,
    version: CLAUDE_PLUGIN_VERSION,
    description: `Read, edit, and comment on ${displayName} (${host}) over its hosted MCP server.`,
    author: {
      name: "nteract",
      url: "https://github.com/nteract/nteract",
    },
    homepage: `${origin}/connect`,
    ...(origin.startsWith("https://") ? { documentationUrl: `${origin}/connect` } : {}),
    ...(isKiloDeployment ? KILO_DIRECTORY_URLS : {}),
    repository: "https://github.com/nteract/nteract",
    license: "BSD-3-Clause",
    keywords: ["pages", "documents", "mcp", "nteract"],
    ...(hasBundledIcon ? { icon: "./logo.png" } : {}),
  };
}

function pluginMcpConfig(origin: string) {
  return {
    mcpServers: {
      pages: {
        type: "http",
        url: `${origin}/mcp`,
        // Pin read/write so initial sign-in does not request pages:share.
        // Pages OAuth consents issue refresh tokens regardless of whether
        // offline_access is requested (worker/oauth.ts allowRefresh: true),
        // and authsu recipes omit offline_access. Omit clientId so Claude uses
        // its published CIMD identity across Chat, Cowork, and Claude Code.
        oauth: {
          scopes: "pages:read pages:write",
        },
      },
    },
  };
}

function pluginSkillMarkdown(origin: string, displayName: string): string {
  return pagesSkillMarkdown(
    origin,
    displayName,
    `   - In **claude.ai** or **Claude Desktop / Cowork**, open **Customize → Plugins → ${displayName}**, connect the \`pages\` connector under **Connectors**, and approve access in your browser. Start a new Cowork task after connecting.
   - If the \`pages\` connector says **"Not available to org members"** on a Team or Enterprise Claude plan, an organization Owner must add the full MCP server URL \`${origin}/mcp\` (including \`/mcp\`, not just the bare hostname) under **Organization settings → Connectors**, leave Client ID and Client Secret blank, and enable it for org members.
   - In **Claude Code**, run \`/mcp\`, choose \`pages\`, and sign in in the browser.
`,
  );
}

function pluginReadmeMarkdown(origin: string, displayName: string): string {
  const host = new URL(origin).host;
  const filename = claudePluginFilename(origin);
  return `# ${displayName} plugin for Claude (${host})

Connects Claude (web, desktop, Cowork, and Claude Code) to the ${displayName} deployment at ${origin} with its remote MCP server and a workflow skill for reading, editing, and commenting on shared Pages and Projects.

## Install

1. Open **Customize → Plugins** in claude.ai or the Claude desktop app.
2. Choose **Add → Upload plugin** and drag this ZIP file into the upload box.
3. Open the installed **${displayName}** plugin, go to **Connectors**, and connect \`pages\` by signing in through your browser.
4. Start a new chat or Cowork task and ask Claude to list your Pages.

### Team and Enterprise plans

If the \`pages\` connector shows **"Not available to org members"**, an organization Owner must add the connector first in **Organization settings → Connectors → Add custom connector**:

- **Server URL:** \`${origin}/mcp\` (include \`/mcp\` — Claude's plugin card shows only the hostname \`${host}\`, and omitting \`/mcp\` fails MCP discovery)
- Leave **OAuth Client ID** and **OAuth Client Secret** blank
- Enable the connector for organization members

### Claude Code

Plugins uploaded to your Claude account also sync to Claude Code on the next session start (run \`/reload-plugins\` in an existing session, then \`/mcp\` to authenticate). To test locally in Claude Code without uploading, extract the archive into its own directory and pass it to \`--plugin-dir\`:

\`\`\`sh
unzip ${filename} -d pages-plugin && claude --plugin-dir ./pages-plugin
\`\`\`

${pluginDataMarkdown(origin)}`;
}

export function claudePluginFiles(env: PluginEnvironment): ZipEntry[] {
  const origin = pagesPublicOrigin(env);
  const brand = resolveDeploymentBrand(env);
  const displayName = brand.name ?? PRODUCT_NAME;
  const hasBundledIcon = brand.markUrl === null;
  const isKiloDeployment = identityProvider(env).id === "kilo";
  const entries: ZipEntry[] = [
    {
      path: ".claude-plugin/plugin.json",
      content:
        JSON.stringify(
          pluginManifest(origin, displayName, hasBundledIcon, isKiloDeployment),
          null,
          2,
        ) + "\n",
    },
    {
      path: ".mcp.json",
      content: JSON.stringify(pluginMcpConfig(origin), null, 2) + "\n",
    },
    {
      path: "skills/pages/SKILL.md",
      content: pluginSkillMarkdown(origin, displayName),
    },
    {
      path: "README.md",
      content: pluginReadmeMarkdown(origin, displayName),
    },
    {
      path: "LICENSE",
      content: PLUGIN_LICENSE_TEXT,
    },
  ];
  if (hasBundledIcon) {
    entries.push({ path: "logo.png", content: pagesPluginIconPng() });
  }
  return entries;
}

export function claudePluginArchive(env: PluginEnvironment) {
  const origin = pagesPublicOrigin(env);
  const files = claudePluginFiles(env);
  return {
    origin,
    filename: claudePluginFilename(origin),
    files,
    bytes: createZip(files),
  };
}

export function claudePluginResponse(request: Request, env: PluginEnvironment): Response {
  if (!["GET", "HEAD"].includes(request.method)) {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (!claudePluginEnabled(env)) {
    return new Response("Claude plugin download requires OAuth client metadata discovery.\n", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const { filename, bytes } = claudePluginArchive(env);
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
