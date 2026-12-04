// Per-deployment CSS custom-property overrides (`PAGES_THEME_TOKENS`).
// One Pages release build serves every deployment; operators customize colors,
// radii, and font stacks via Wrangler vars without forking components or
// relaxing `style-src 'self'`.

export const DEPLOYMENT_THEME_PATH = "/deployment-theme.css";

/** Allowlisted semantic custom properties from `src/styles/notebook-tokens.css`
 * and `apps/pages/viewer/style.css` that a deployment may override. */
export const ALLOWED_THEME_TOKENS: ReadonlySet<string> = new Set([
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--danger-action",
  "--danger-action-foreground",
  "--border",
  "--input",
  "--ring",
  "--radius",
  "--sev-info",
  "--sev-warn",
  "--sev-ok",
  "--sev-error",
  "--output-ui-font",
  "--output-mono-font",
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--chart-6",
  "--group-shared",
  "--group-device",
  "--comment-anchor",
  "--comment-anchor-line",
]);

const MAX_VALUE_LENGTH = 120;
const FORBIDDEN_VALUE = /[;{}\\/@<>]|\/\*|\*\/|(?:url|expression|image-set)\s*\(/i;

function isControlChar(code: number): boolean {
  return code < 0x20 || code === 0x7f;
}

function validTokenValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_VALUE_LENGTH) return null;
  if (FORBIDDEN_VALUE.test(trimmed)) return null;
  for (let i = 0; i < trimmed.length; i++) {
    if (isControlChar(trimmed.charCodeAt(i))) return null;
  }
  return trimmed;
}

function formatDeclarations(entries: unknown): string {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return "";
  const declarations: string[] = [];
  for (const [name, rawValue] of Object.entries(entries)) {
    if (!ALLOWED_THEME_TOKENS.has(name)) continue;
    const value = validTokenValue(rawValue);
    if (value !== null) declarations.push(`${name}:${value}`);
  }
  return declarations.join(";");
}

/**
 * Compile `PAGES_THEME_TOKENS` (JSON string) into a minimal CSS stylesheet.
 * Accepts either `{ "light": { ... }, "dark": { ... } }` or a flat token map
 * applied to `:root`. Invalid JSON, unknown token names, or unsafe values are
 * silently dropped so a misconfigured var never breaks the app.
 */
export function compileDeploymentThemeCss(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
  const record = parsed as Record<string, unknown>;
  const hasSplit = "light" in record || "dark" in record;
  const light = formatDeclarations(hasSplit ? record.light : record);
  const dark = hasSplit ? formatDeclarations(record.dark) : "";
  const blocks: string[] = [];
  if (light) blocks.push(`:root{${light}}`);
  if (dark) blocks.push(`:root.dark,[data-theme="dark"]{${dark}}`);
  return blocks.join("\n");
}

function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Stylesheet `<link>` tag for `/deployment-theme.css?v=<hash>`, or `""` when
 * `PAGES_THEME_TOKENS` produces no overrides (adding zero network requests on
 * unconfigured deployments).
 */
export function deploymentThemeLink(raw: unknown): string {
  const css = compileDeploymentThemeCss(raw);
  if (!css) return "";
  return `<link rel="stylesheet" href="${DEPLOYMENT_THEME_PATH}?v=${shortHash(css)}">`;
}

/**
 * Inject the deployment theme `<link>` before `</head>` on `text/html`
 * responses when `PAGES_THEME_TOKENS` is configured. Unconfigured deployments,
 * bodyless (`HEAD`) responses, and non-HTML responses pass through untouched
 * without reading the body. Defaults to `status === 200`; pass
 * `{ anyStatus: true }` for intentionally themed non-200 HTML (such as the
 * 503 starting page).
 */
export async function injectDeploymentTheme(
  response: Response,
  raw: unknown,
  options: { anyStatus?: boolean } = {},
): Promise<Response> {
  const link = deploymentThemeLink(raw);
  if (!link) return response;
  if (!options.anyStatus && response.status !== 200) return response;
  if (response.body === null) return response;
  if (!(response.headers.get("content-type") ?? "").startsWith("text/html")) return response;
  const body = await response.text();
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding", "etag", "last-modified"])
    headers.delete(name);
  if (!body.includes("</head>")) {
    return new Response(body, { status: response.status, headers });
  }
  const updated = body.replace("</head>", () => `${link}</head>`);
  return new Response(updated, { status: response.status, headers });
}

/**
 * Serve `GET`/`HEAD` `/deployment-theme.css` with same-origin CSS headers.
 */
export function deploymentThemeResponse(
  request: Request,
  env: { PAGES_THEME_TOKENS?: unknown },
): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const css = compileDeploymentThemeCss(env.PAGES_THEME_TOKENS);
  return new Response(request.method === "HEAD" ? null : css, {
    status: 200,
    headers: {
      "Content-Type": "text/css; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
