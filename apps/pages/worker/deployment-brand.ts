// Per-deployment brand wordmark and logo mark overrides (`PAGES_BRAND_NAME`,
// `PAGES_BRAND_MARK_URL`, `PAGES_BRAND_MARK_DARK_URL`).
// One Pages build serves every deployment; operators customize the product
// wordmark, tab title, favicon, and light/dark header marks via Wrangler vars
// without forking components or relaxing CSP.

import { pagesFaviconIco } from "../claude-plugin-icon.ts";
import {
  BRAND_MARK_DARK_SVG,
  BRAND_MARK_HTML,
  BRAND_MARK_SVG,
  FAVICON_LINK,
  WAITING_MARK_HTML,
} from "../shared/brand-mark.ts";
import { PRODUCT_NAME } from "../shared/product.ts";
import { escapeHtml } from "./site-tags.ts";

export const BRAND_MARK_PATH = "/brand-mark.svg";
export const BRAND_MARK_DARK_PATH = "/brand-mark-dark.svg";
export const FAVICON_ICO_PATH = "/favicon.ico";

export type DeploymentBrandEnv = {
  PAGES_BRAND_NAME?: unknown;
  PAGES_BRAND_MARK_URL?: unknown;
  PAGES_BRAND_MARK_DARK_URL?: unknown;
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN?: unknown;
};

export type DeploymentBrandConfig = Readonly<{
  name: string | null;
  markUrl: string | null;
  markDarkUrl: string | null;
}>;

const MAX_BRAND_NAME_LENGTH = 40;
const BRAND_PATHS = new Set([BRAND_MARK_PATH, BRAND_MARK_DARK_PATH, FAVICON_ICO_PATH]);

function isControlChar(code: number): boolean {
  return code < 0x20 || code === 0x7f;
}

function validBrandName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_BRAND_NAME_LENGTH) return null;
  for (let i = 0; i < trimmed.length; i++) {
    if (isControlChar(trimmed.charCodeAt(i))) return null;
  }
  return trimmed;
}

function validBrandMarkUrl(raw: unknown, selfOrigins: ReadonlySet<string>): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
  if (BRAND_PATHS.has(parsed.pathname) && selfOrigins.has(parsed.origin)) return null;
  return parsed.href;
}

function selfOriginsOf(env: DeploymentBrandEnv, requestUrl?: URL): Set<string> {
  const origins = new Set<string>();
  if (requestUrl) origins.add(requestUrl.origin);
  if (typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string") {
    const publicUrl = URL.parse(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN);
    if (publicUrl) origins.add(publicUrl.origin);
  }
  return origins;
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
 * Resolve validated brand overrides from `env`. Unset or invalid fields resolve
 * to `null`, leaving the built-in Pages wordmark and SVG mark untouched.
 */
export function resolveDeploymentBrand(
  env: DeploymentBrandEnv | null | undefined,
  requestUrl?: URL,
): DeploymentBrandConfig {
  if (!env) return Object.freeze({ name: null, markUrl: null, markDarkUrl: null });
  const selfOrigins = selfOriginsOf(env, requestUrl);
  const name = validBrandName(env.PAGES_BRAND_NAME);
  const markUrl = validBrandMarkUrl(env.PAGES_BRAND_MARK_URL, selfOrigins);
  const markDarkUrl = validBrandMarkUrl(env.PAGES_BRAND_MARK_DARK_URL, selfOrigins) ?? markUrl;
  return Object.freeze({ name, markUrl, markDarkUrl });
}

export function brandAssetHref(basePath: string, targetUrl: string | null): string {
  if (!targetUrl) return basePath;
  return `${basePath}?v=${shortHash(targetUrl)}`;
}

/**
 * Serve `GET`/`HEAD` `/brand-mark.svg` and `/brand-mark-dark.svg`. Redirects
 * (`302`, `Referrer-Policy: no-referrer`) to the configured HTTPS asset when
 * set (unless `?default` is requested), or falls back to the built-in SVG.
 */
export function deploymentBrandAssetResponse(
  request: Request,
  url: URL,
  env: DeploymentBrandEnv,
): Response | null {
  if (!BRAND_PATHS.has(url.pathname)) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const dark = url.pathname === BRAND_MARK_DARK_PATH;
  const brand = resolveDeploymentBrand(env, url);
  const target = dark ? brand.markDarkUrl : brand.markUrl;
  if (!url.searchParams.has("default") && target) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: target,
        "Cache-Control": "public, max-age=300",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
  if (url.pathname === FAVICON_ICO_PATH) {
    const ico = pagesFaviconIco();
    return new Response(request.method === "HEAD" ? null : ico, {
      status: 200,
      headers: {
        "Content-Type": "image/x-icon",
        "Content-Length": String(ico.byteLength),
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  return new Response(
    request.method === "HEAD" ? null : dark ? BRAND_MARK_DARK_SVG : BRAND_MARK_SVG,
    {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    },
  );
}

/**
 * True when the response's CSP allows same-origin or HTTPS images (evaluating
 * `img-src`, or `default-src` when `img-src` is omitted), so external/same-origin
 * mark URLs do not replace an inlined `data:` mark on restricted pages.
 */
function cspAllowsSameOriginImages(headers: Headers): boolean {
  const csp = headers.get("content-security-policy");
  if (!csp) return true;
  const directives = csp.split(";").map((part) => part.trim());
  const effective =
    directives.find((part) => /^img-src\b/i.test(part)) ??
    directives.find((part) => /^default-src\b/i.test(part));
  if (!effective) return true;
  return /\s(?:'self'|https:|\*)(?:\s|$)/i.test(effective);
}

const TITLE_SUFFIX = new RegExp(`(<title>(?:[^<]*· )?)${PRODUCT_NAME}(</title>)`);
const OG_SITE_NAME = new RegExp(`(<meta property="og:site_name" content=")${PRODUCT_NAME}(">)`);
const OG_TITLE = new RegExp(`(<meta property="og:title" content=")${PRODUCT_NAME}(">)`);
const TWITTER_TITLE = new RegExp(`(<meta name="twitter:title" content=")${PRODUCT_NAME}(">)`);
const HEADER_BRAND = `>${BRAND_MARK_HTML}${PRODUCT_NAME}</a>`;
const TEXT_ONLY_HEADER_BRAND = `<a class="brand" href="/">${PRODUCT_NAME}</a>`;

/**
 * Rewrite an HTML response with deployment brand overrides (wordmark, `<title>`,
 * `og:site_name`, favicon, header brand mark, and `<meta name="pages-brand">`
 * for the SPA viewer). Unconfigured deployments, non-HTML responses, and
 * bodyless (`HEAD`) responses pass through untouched without reading the body.
 */
export async function injectDeploymentBrand(
  response: Response,
  env: DeploymentBrandEnv,
  options: { anyStatus?: boolean; requestUrl?: URL } = {},
): Promise<Response> {
  const brand = resolveDeploymentBrand(env, options.requestUrl);
  if (!brand.name && !brand.markUrl && !brand.markDarkUrl) return response;
  if (!options.anyStatus && response.status !== 200) return response;
  if (response.body === null) return response;
  if (!(response.headers.get("content-type") ?? "").startsWith("text/html")) return response;

  const allowMarks = cspAllowsSameOriginImages(response.headers);
  const markHref =
    allowMarks && brand.markUrl ? brandAssetHref(BRAND_MARK_PATH, brand.markUrl) : null;
  const markDarkHref =
    allowMarks && brand.markDarkUrl
      ? brandAssetHref(BRAND_MARK_DARK_PATH, brand.markDarkUrl)
      : markHref;

  const payload: Record<string, string> = {};
  if (brand.name) payload.name = brand.name;
  if (markHref) payload.mark = markHref;
  if (markDarkHref) payload.markDark = markDarkHref;
  // A page whose CSP blocks the operator's mark shows no mark: the built-in one
  // would put the Pages logo on another brand's page.
  const markBlocked = brand.markUrl !== null && !allowMarks;
  const hasPayload = Object.keys(payload).length > 0;
  if (!hasPayload && !markBlocked) return response;

  let body = await response.text();
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding", "etag", "last-modified"])
    headers.delete(name);

  const escapedName = brand.name ? escapeHtml(brand.name) : null;
  if (escapedName) {
    body = body.replace(
      TITLE_SUFFIX,
      (_m, before: string, after: string) => `${before}${escapedName}${after}`,
    );
    body = body.replace(
      OG_SITE_NAME,
      (_m, before: string, after: string) => `${before}${escapedName}${after}`,
    );
    body = body.replace(
      OG_TITLE,
      (_m, before: string, after: string) => `${before}${escapedName}${after}`,
    );
    body = body.replace(
      TWITTER_TITLE,
      (_m, before: string, after: string) => `${before}${escapedName}${after}`,
    );
  }
  if (markHref) {
    const customFavicon = `<link rel="icon" href="${escapeHtml(markHref)}">`;
    if (body.includes(FAVICON_LINK)) {
      body = body.replace(FAVICON_LINK, () => customFavicon);
    }
  }
  if (body.includes(HEADER_BRAND)) {
    const renderedMark =
      markHref && markDarkHref
        ? `<img class="brand-mark" src="${escapeHtml(markHref)}" alt="" width="24" height="24">` +
          `<img class="brand-mark brand-mark-dark" src="${escapeHtml(markDarkHref)}" alt="" width="24" height="24">`
        : markBlocked
          ? ""
          : BRAND_MARK_HTML;
    const renderedName = escapedName ?? PRODUCT_NAME;
    body = body.replace(HEADER_BRAND, () => `>${renderedMark}${renderedName}</a>`);
  } else if (escapedName && body.includes(TEXT_ONLY_HEADER_BRAND)) {
    body = body.replace(
      TEXT_ONLY_HEADER_BRAND,
      () => `<a class="brand" href="/">${escapedName}</a>`,
    );
  }
  // The waiting screen shows an operator's mark as the viewer does
  // (viewer/SessionGate.tsx): an image, which doesn't move.
  if (markHref && markDarkHref)
    body = body.replace(
      WAITING_MARK_HTML,
      () =>
        `<img class="brand-mark session-gate-mark" src="${escapeHtml(markHref)}" alt="" width="56" height="56">` +
        `<img class="brand-mark brand-mark-dark session-gate-mark" src="${escapeHtml(markDarkHref)}" alt="" width="56" height="56">`,
    );
  else if (markBlocked) body = body.replace(WAITING_MARK_HTML, "");
  if (hasPayload && body.includes("</head>")) {
    const meta = `<meta name="pages-brand" content="${escapeHtml(JSON.stringify(payload))}">`;
    body = body.replace("</head>", () => `${meta}</head>`);
  }
  return new Response(body, { status: response.status, headers });
}
