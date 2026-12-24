import assert from "node:assert/strict";
import test from "node:test";
import {
  BRAND_MARK_DARK_SVG,
  BRAND_MARK_HTML,
  WAITING_MARK_HTML,
  BRAND_MARK_SVG,
  FAVICON_LINK,
} from "../shared/brand-mark.ts";
import worker from "./index.ts";
import { gatewayFixture, publicOrigin } from "./gateway-fixture.mjs";
import { html as oauthPage } from "./oauth.ts";
import {
  BRAND_MARK_DARK_PATH,
  BRAND_MARK_PATH,
  FAVICON_ICO_PATH,
  deploymentBrandAssetResponse,
  injectDeploymentBrand,
  resolveDeploymentBrand,
} from "./deployment-brand.ts";

const sampleShell = () =>
  `<!doctype html><html><head><title>Pages</title>${FAVICON_LINK}` +
  `<meta property="og:site_name" content="Pages"><meta property="og:title" content="Pages"><meta name="twitter:title" content="Pages"></head>` +
  `<body><header class="app-header"><a href="/" class="brand">${BRAND_MARK_HTML}Pages</a></header>` +
  `<div class="session-gate-emblem">${WAITING_MARK_HTML}</div></body></html>`;

test("resolveDeploymentBrand validates name and HTTPS mark URLs, falling back dark mark to light mark", () => {
  const reqUrl = new URL("https://draft.quill.pub/");
  assert.deepEqual(resolveDeploymentBrand({}, reqUrl), {
    name: null,
    markUrl: null,
    markDarkUrl: null,
  });

  assert.deepEqual(
    resolveDeploymentBrand(
      {
        PAGES_BRAND_NAME: "  Quill  ",
        PAGES_BRAND_MARK_URL: "https://cdn.example.test/quill-mark.svg",
      },
      reqUrl,
    ),
    {
      name: "Quill",
      markUrl: "https://cdn.example.test/quill-mark.svg",
      markDarkUrl: "https://cdn.example.test/quill-mark.svg",
    },
  );

  // Rejects control chars, over-length names, non-HTTPS, credentials, and self-loops.
  assert.deepEqual(
    resolveDeploymentBrand(
      {
        PAGES_BRAND_NAME: "Bad\nName",
        PAGES_BRAND_MARK_URL: "http://insecure.example/mark.svg",
        PAGES_BRAND_MARK_DARK_URL: "https://draft.quill.pub/brand-mark-dark.svg",
      },
      reqUrl,
    ),
    { name: null, markUrl: null, markDarkUrl: null },
  );

  assert.deepEqual(
    resolveDeploymentBrand(
      {
        PAGES_BRAND_NAME: "x".repeat(41),
        PAGES_BRAND_MARK_URL: "https://user:pass@cdn.example.test/mark.svg",
      },
      reqUrl,
    ),
    { name: null, markUrl: null, markDarkUrl: null },
  );
});

test("deploymentBrandAssetResponse redirects to HTTPS asset, falls back on ?default, and refuses POST", async () => {
  const env = {
    PAGES_BRAND_MARK_URL: "https://cdn.example.test/light.svg",
    PAGES_BRAND_MARK_DARK_URL: "https://cdn.example.test/dark.svg",
  };
  const lightUrl = new URL(`https://example.test${BRAND_MARK_PATH}`);
  const redir = deploymentBrandAssetResponse(new Request(lightUrl), lightUrl, env);
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get("location"), "https://cdn.example.test/light.svg");
  assert.equal(redir.headers.get("referrer-policy"), "no-referrer");

  const darkUrl = new URL(`https://example.test${BRAND_MARK_DARK_PATH}`);
  const darkRedir = deploymentBrandAssetResponse(new Request(darkUrl), darkUrl, env);
  assert.equal(darkRedir.status, 302);
  assert.equal(darkRedir.headers.get("location"), "https://cdn.example.test/dark.svg");

  const defUrl = new URL(`https://example.test${BRAND_MARK_PATH}?default=1`);
  const defRes = deploymentBrandAssetResponse(new Request(defUrl), defUrl, env);
  assert.equal(defRes.status, 200);
  assert.equal(defRes.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assert.equal(await defRes.text(), BRAND_MARK_SVG);

  const defDarkUrl = new URL(`https://example.test${BRAND_MARK_DARK_PATH}`);
  const defDarkRes = deploymentBrandAssetResponse(new Request(defDarkUrl), defDarkUrl, {});
  assert.equal(defDarkRes.status, 200);
  assert.equal(await defDarkRes.text(), BRAND_MARK_DARK_SVG);

  const postRes = deploymentBrandAssetResponse(
    new Request(lightUrl, { method: "POST" }),
    lightUrl,
    env,
  );
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get("allow"), "GET, HEAD");

  // /favicon.ico serves a PNG-in-ICO by default and redirects when custom mark is set.
  const icoUrl = new URL(`https://example.test${FAVICON_ICO_PATH}`);
  const icoRes = deploymentBrandAssetResponse(new Request(icoUrl), icoUrl, {});
  assert.equal(icoRes.status, 200);
  assert.equal(icoRes.headers.get("content-type"), "image/x-icon");
  const icoBytes = new Uint8Array(await icoRes.arrayBuffer());
  assert.equal(Number(icoRes.headers.get("content-length")), icoBytes.byteLength);
  const icoView = new DataView(icoBytes.buffer);
  assert.equal(icoView.getUint16(0, true), 0);
  assert.equal(icoView.getUint16(2, true), 1);
  assert.equal(icoView.getUint16(4, true), 1);
  assert.equal(icoBytes[6], 32);
  assert.equal(icoBytes[7], 32);
  assert.deepEqual(
    Array.from(icoBytes.slice(22, 30)),
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );

  const icoHead = deploymentBrandAssetResponse(new Request(icoUrl, { method: "HEAD" }), icoUrl, {});
  assert.equal(icoHead.status, 200);
  assert.equal((await icoHead.arrayBuffer()).byteLength, 0);

  const icoRedir = deploymentBrandAssetResponse(new Request(icoUrl), icoUrl, env);
  assert.equal(icoRedir.status, 302);
  assert.equal(icoRedir.headers.get("location"), "https://cdn.example.test/light.svg");
});

test("injectDeploymentBrand is zero-overhead when unset, rewrites brand safely, and respects img-src data: CSP", async () => {
  const untouchedRes = new Response(sampleShell(), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  assert.equal(await injectDeploymentBrand(untouchedRes, {}), untouchedRes);

  const env = {
    PAGES_BRAND_NAME: 'Quill & "Co" <3',
    PAGES_BRAND_MARK_URL: "https://cdn.example.test/light.svg",
    PAGES_BRAND_MARK_DARK_URL: "https://cdn.example.test/dark.svg",
  };
  const original = new Response(sampleShell(), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      etag: '"v1"',
      "content-length": "999",
    },
  });
  const rewritten = await injectDeploymentBrand(original, env);
  assert.equal(rewritten.headers.get("etag"), null);
  assert.equal(rewritten.headers.get("content-length"), null);
  const html = await rewritten.text();
  assert.match(html, /<title>Quill &amp; &quot;Co&quot; &lt;3<\/title>/);
  assert.match(html, /<meta property="og:site_name" content="Quill &amp; &quot;Co&quot; &lt;3">/);
  assert.match(html, /<meta property="og:title" content="Quill &amp; &quot;Co&quot; &lt;3">/);
  assert.match(html, /<meta name="twitter:title" content="Quill &amp; &quot;Co&quot; &lt;3">/);
  assert.match(html, /<link rel="icon" href="\/brand-mark\.svg\?v=[0-9a-f]{8}">/);
  assert.match(html, /src="\/brand-mark\.svg\?v=[0-9a-f]{8}"/);
  assert.match(html, /src="\/brand-mark-dark\.svg\?v=[0-9a-f]{8}"/);
  assert.match(html, /<meta name="pages-brand" content="[^"]+">/);
  assert.equal(html.includes(WAITING_MARK_HTML), false, "the wait shows the operator's mark");
  assert.match(html, /class="brand-mark session-gate-mark" src="\/brand-mark\.svg\?v=/);
  assert.doesNotMatch(html, /<3<\/title>/, "HTML-escapes brand name");

  // OAuth responses restrict img-src to data: only and use text-only header brand.
  const oauthRes = new Response(
    `<!doctype html><html><head><title>Sign in · Pages</title>${FAVICON_LINK}</head>` +
      `<body><header><a class="brand" href="/">Pages</a></header></body></html>`,
    {
      status: 401,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; img-src data:; style-src 'self'",
      },
    },
  );
  const oauthOut = await injectDeploymentBrand(oauthRes, env, { anyStatus: true });
  assert.equal(oauthOut.status, 401);
  const oauthHtml = await oauthOut.text();
  assert.match(oauthHtml, /<title>Sign in · Quill &amp; &quot;Co&quot; &lt;3<\/title>/);
  assert.match(oauthHtml, /<a class="brand" href="\/">Quill &amp; &quot;Co&quot; &lt;3<\/a>/);
  assert.doesNotMatch(oauthHtml, /\/brand-mark\.svg/, "keeps data: mark under img-src data: CSP");

  // The consent page: a custom mark that its CSP blocks leaves the wordmark alone.
  const consentPage = () => oauthPage("Connect", "<p>Allow access?</p>");
  const consentHeader = async (brandEnv) => {
    const page = await injectDeploymentBrand(consentPage(), brandEnv, { anyStatus: true });
    const text = await page.text();
    return { text, header: text.slice(text.indexOf("<header"), text.indexOf("</header>")) };
  };
  const branded = await consentHeader(env);
  assert.match(branded.header, /<a class="brand" href="\/">Quill &amp; &quot;Co&quot; &lt;3<\/a>/);
  assert.ok(branded.text.includes(FAVICON_LINK), "keeps the inlined tab icon");
  const markOnly = await consentHeader({ PAGES_BRAND_MARK_URL: env.PAGES_BRAND_MARK_URL });
  assert.match(markOnly.header, /<a class="brand" href="\/">Pages<\/a>/);
  assert.doesNotMatch(markOnly.text, /pages-brand/);
  const nameOnly = await consentHeader({ PAGES_BRAND_NAME: "Quill" });
  assert.ok(nameOnly.header.includes(`${BRAND_MARK_HTML}Quill</a>`));

  // CSP with default-src 'none' and no img-src also skips external mark URLs.
  const strictCspRes = new Response(sampleShell(), {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'self'",
    },
  });
  const strictHtml = await (
    await injectDeploymentBrand(strictCspRes, env, { anyStatus: true })
  ).text();
  assert.match(strictHtml, /<title>Quill &amp; &quot;Co&quot; &lt;3<\/title>/);
  assert.doesNotMatch(strictHtml, /\/brand-mark\.svg/, "respects default-src 'none' fallback");
  assert.ok(!strictHtml.includes(BRAND_MARK_HTML));
  assert.ok(!strictHtml.includes(WAITING_MARK_HTML));

  // Bodyless HEAD response passes through untouched.
  const headRes = new Response(null, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  assert.equal(await injectDeploymentBrand(headRes, env), headRes);
});

test("gateway serves /brand-mark.svg and rewrites shell HTML when PAGES_BRAND_* is configured", async (t) => {
  const f = await gatewayFixture(t);
  const assets = {
    fetch: async (request) =>
      new Response(request.method === "HEAD" ? null : sampleShell(), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  };
  const baseEnv = { ...f.env, ASSETS: assets };
  const brandedEnv = {
    ...baseEnv,
    PAGES_BRAND_NAME: "Quill",
    PAGES_BRAND_MARK_URL: "https://cdn.example.test/quill.svg",
  };

  const markRes = await worker.fetch(new Request(`${publicOrigin}${BRAND_MARK_PATH}`), brandedEnv, {
    waitUntil() {},
  });
  assert.equal(markRes.status, 302);
  assert.equal(markRes.headers.get("location"), "https://cdn.example.test/quill.svg");

  const defaultShell = await worker.fetch(new Request(`${publicOrigin}/`), baseEnv, {
    waitUntil() {},
  });
  assert.doesNotMatch(await defaultShell.text(), /pages-brand/);

  const brandedShell = await worker.fetch(new Request(`${publicOrigin}/`), brandedEnv, {
    waitUntil() {},
  });
  const html = await brandedShell.text();
  assert.match(html, /<title>Quill<\/title>/);
  assert.match(html, /<meta name="pages-brand" content="/);
});
