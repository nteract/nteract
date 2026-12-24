/** Self-contained HTML error landing page for early Worker failures.
 *
 * `wrangler.jsonc` runs the Worker before static assets (`run_worker_first`),
 * so CSS and JS under `/assets/*` are unreachable when secrets or config checks
 * fail at the entry point. This module answers browser navigations with inline
 * CSS and data-URI brand marks only, while keeping the JSON contract for
 * `/health`, API, MCP, well-known, and non-browser callers. */

import { BRAND_MARK_HTML, FAVICON_LINK } from "../shared/brand-mark.ts";
import { PRODUCT_NAME, tabTitle } from "../shared/product.ts";

export type EarlyFailure =
  | { code: "server_misconfigured" }
  | { code: "secrets_unavailable"; retryAfterSeconds: number };

const ERROR_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'";

const INLINE_STYLE = `
:root {
  color-scheme: light dark;
  --background: oklch(1 0 0);
  --foreground: oklch(0.145 0 0);
  --primary: oklch(0.205 0 0);
  --primary-foreground: oklch(0.985 0 0);
  --muted-foreground: oklch(0.556 0 0);
  --border: oklch(0.922 0 0);
  --ring: oklch(0.708 0 0);
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-synthesis: none;
  font-size: 16px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --background: oklch(0.145 0 0);
    --foreground: oklch(0.985 0 0);
    --primary: oklch(0.922 0 0);
    --primary-foreground: oklch(0.205 0 0);
    --muted-foreground: oklch(0.708 0 0);
    --border: oklch(1 0 0 / 10%);
    --ring: oklch(0.556 0 0);
  }
  .brand-mark:not(.brand-mark-dark) { display: none; }
  .brand-mark-dark { display: inline; }
}
*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  background: var(--background);
  color: var(--foreground);
}
.app-header {
  display: flex;
  align-items: center;
  min-height: 64px;
  padding: 0.65rem 1.5rem;
  background: var(--background);
  border-bottom: 1px solid var(--border);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
  font-size: 1rem;
  font-weight: 650;
  letter-spacing: -0.035em;
  text-decoration: none;
  color: var(--primary);
}
.brand-mark {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  vertical-align: middle;
}
.brand-mark-dark { display: none; }
.error-page {
  width: min(100%, 760px);
  margin: 0 auto;
  padding: 3rem 1.5rem 5rem;
  line-height: 1.6;
}
.error-page h1 {
  font-size: clamp(1.9rem, 5vw, 2.5rem);
  font-weight: 600;
  letter-spacing: -0.05em;
  line-height: 1.15;
  margin: 0 0 0.65rem;
}
.error-message {
  font-size: 1.1rem;
  color: var(--muted-foreground);
  margin: 0 0 2.5rem;
  max-width: 52ch;
}
.error-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem 1.25rem;
  margin: 0;
}
.primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.45rem;
  background: var(--primary);
  color: var(--primary-foreground);
  font-weight: 550;
  text-decoration: none;
  padding: 0.65rem 1rem;
  border: 1px solid transparent;
  border-radius: 0.5rem;
}
.primary:hover {
  background: color-mix(in srgb, var(--primary) 85%, var(--background));
}
a:focus-visible {
  outline: 1px solid var(--ring);
  outline-offset: 0;
}
@media (max-width: 600px) {
  .app-header { padding: 0.65rem 1.25rem; }
  .error-page { padding: 2rem 1.25rem 3rem; }
}
`.trim();

const COPY = {
  secrets_unavailable: {
    title: "Pages is temporarily unavailable",
    message:
      "Pages couldn't load its runtime configuration right now. This usually clears up in a moment.",
  },
  server_misconfigured: {
    title: "Pages is unavailable right now",
    message:
      "The service hit a configuration error and needs an update before it can serve pages again.",
  },
} as const;

function isErrorPagePath(pathname: string): boolean {
  if (pathname === "/health" || pathname === "/mcp") return false;
  if (pathname.startsWith("/api/")) return false;
  if (pathname.startsWith("/.well-known/")) return false;
  if (pathname.startsWith("/internal/")) return false;
  return true;
}

function prefersHtml(accept: string): boolean {
  let html = 0;
  let other = 0;
  for (const range of accept.toLowerCase().split(",")) {
    const [type, ...params] = range.split(";").map((part) => part.trim());
    const q = params.find((param) => param.startsWith("q="));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    if (!Number.isFinite(weight)) continue;
    if (type === "text/html") html = Math.max(html, weight);
    else if (type) other = Math.max(other, weight);
  }
  return html > 0 && html >= other;
}

export function isErrorPageNavigation(request: Request): boolean {
  if (!["GET", "HEAD"].includes(request.method)) return false;
  if (request.headers.has("authorization")) return false;
  if (!isErrorPagePath(new URL(request.url).pathname)) return false;
  const mode = request.headers.get("sec-fetch-mode");
  if (mode !== null) return mode === "navigate";
  return prefersHtml(request.headers.get("accept") ?? "");
}

function errorDocument(code: EarlyFailure["code"]): string {
  const { title, message } = COPY[code];
  return (
    `<!doctype html><html lang="en"><head>` +
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${tabTitle(title)}</title>` +
    `${FAVICON_LINK}` +
    `<style>${INLINE_STYLE}</style>` +
    `</head><body>` +
    `<header class="app-header"><a class="brand" href="/">${BRAND_MARK_HTML}${PRODUCT_NAME}</a></header>` +
    `<main class="error-page">` +
    `<h1>${title}</h1>` +
    `<p class="error-message" role="status">${message}</p>` +
    `<p class="error-actions"><a class="primary" href="">Try again</a></p>` +
    `</main></body></html>`
  );
}

export function earlyFailureResponse(request: Request, failure: EarlyFailure): Response {
  const status = failure.code === "secrets_unavailable" ? 503 : 500;
  if (isErrorPageNavigation(request)) {
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      Vary: "Accept, Sec-Fetch-Mode",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": ERROR_PAGE_CSP,
    });
    if (failure.code === "secrets_unavailable") {
      headers.set("Retry-After", String(failure.retryAfterSeconds));
    }
    return new Response(request.method === "HEAD" ? null : errorDocument(failure.code), {
      status,
      headers,
    });
  }

  if (failure.code === "secrets_unavailable") {
    return Response.json(
      {
        error: "Pages is temporarily unavailable",
        code: "secrets_unavailable",
        retryable: true,
        retry_after_ms: failure.retryAfterSeconds * 1000,
      },
      {
        status: 503,
        headers: {
          "cache-control": "no-store",
          "retry-after": String(failure.retryAfterSeconds),
        },
      },
    );
  }

  return Response.json(
    { error: "Pages is misconfigured", code: "server_misconfigured" },
    { status: 500, headers: { "cache-control": "no-store" } },
  );
}

export function serverMisconfiguredResponse(request?: Request): Response {
  if (request) return earlyFailureResponse(request, { code: "server_misconfigured" });
  return Response.json(
    { error: "Pages is misconfigured", code: "server_misconfigured" },
    { status: 500, headers: { "cache-control": "no-store" } },
  );
}
