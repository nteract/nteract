import assert from "node:assert/strict";
import test from "node:test";
import worker from "./index.ts";
import { gatewayFixture, publicOrigin } from "./gateway-fixture.mjs";
import {
  DEPLOYMENT_THEME_PATH,
  compileDeploymentThemeCss,
  deploymentThemeLink,
  deploymentThemeResponse,
  injectDeploymentTheme,
} from "./deployment-theme.ts";

test("compileDeploymentThemeCss emits flat and light/dark allowlisted overrides", () => {
  assert.equal(compileDeploymentThemeCss(undefined), "");
  assert.equal(compileDeploymentThemeCss(""), "");
  assert.equal(compileDeploymentThemeCss("{bad json"), "");

  assert.equal(
    compileDeploymentThemeCss(JSON.stringify({ "--primary": "#1a56db", "--radius": "0.5rem" })),
    ":root{--primary:#1a56db;--radius:0.5rem}",
  );

  assert.equal(
    compileDeploymentThemeCss(
      JSON.stringify({
        light: { "--primary": "#1a56db", "--background": "#fcfcfa" },
        dark: { "--primary": "#60a5fa", "--background": "#101216" },
      }),
    ),
    ':root{--primary:#1a56db;--background:#fcfcfa}\n:root.dark,[data-theme="dark"]{--primary:#60a5fa;--background:#101216}',
  );
});

test("compileDeploymentThemeCss rejects unknown tokens and CSS injection payloads", () => {
  const css = compileDeploymentThemeCss(
    JSON.stringify({
      "--unknown-token": "red",
      "--surface": "#fff",
      "--primary": "#111; } body { display: none",
      "--background": "url(https://evil.example/a.png)",
      "--accent": "expression(alert(1))",
      "--border": "#ccc /* comment */",
      "--ring": "#333\ncolor:red",
      "--radius": "0.5rem",
    }),
  );
  assert.equal(css, ":root{--radius:0.5rem}");
});

test("deploymentThemeLink and injectDeploymentTheme are zero-overhead when unconfigured", async () => {
  assert.equal(deploymentThemeLink(undefined), "");
  const original = new Response("<html><head><title>x</title></head><body>ok</body></html>", {
    headers: { "content-type": "text/html; charset=utf-8", "content-length": "57" },
  });
  const untouched = await injectDeploymentTheme(original, undefined);
  assert.equal(untouched, original, "unconfigured deployments pass the Response through untouched");

  const raw = JSON.stringify({ "--primary": "#2563eb" });
  const link = deploymentThemeLink(raw);
  assert.match(link, /^<link rel="stylesheet" href="\/deployment-theme\.css\?v=[0-9a-f]{8}">$/);
  const withValidators = new Response("<html><head><title>x</title></head><body>ok</body></html>", {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-length": "57",
      "content-encoding": "gzip",
      etag: '"v1"',
      "last-modified": "Thu, 03 Dec 2026 00:00:00 GMT",
    },
  });
  const injected = await injectDeploymentTheme(withValidators, raw);
  for (const h of ["content-length", "content-encoding", "etag", "last-modified"])
    assert.equal(injected.headers.get(h), null, `strips ${h}`);
  assert.equal(
    await injected.text(),
    `<html><head><title>x</title>${link}</head><body>ok</body></html>`,
  );

  // Non-HTML, bodyless HEAD, 404, and no-</head> HTML responses behave safely.
  const jsonRes = new Response('{"ok":true}', {
    headers: { "content-type": "application/json" },
  });
  assert.equal(await injectDeploymentTheme(jsonRes, raw), jsonRes);

  const headRes = new Response(null, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  assert.equal(await injectDeploymentTheme(headRes, raw), headRes);

  const notFound = new Response("<html><head></head><body>404</body></html>", {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  assert.equal(await injectDeploymentTheme(notFound, raw), notFound);

  const starting503 = new Response("<html><head></head><body>starting</body></html>", {
    status: 503,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  const themed503 = await injectDeploymentTheme(starting503, raw, { anyStatus: true });
  assert.equal(themed503.status, 503);
  assert.match(await themed503.text(), /\/deployment-theme\.css\?v=/);

  const headless = new Response("<html><body>no head</body></html>", {
    headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" },
  });
  const headlessOut = await injectDeploymentTheme(headless, raw);
  assert.equal(headlessOut.headers.get("content-encoding"), null);
  assert.equal(await headlessOut.text(), "<html><body>no head</body></html>");
});

test("gateway serves /deployment-theme.css unauthenticated and injects link on shells only when set", async (t) => {
  const f = await gatewayFixture(t);
  const assets = {
    fetch: async (request) =>
      new Response(
        request.method === "HEAD"
          ? null
          : "<!doctype html><html><head><title>Pages</title></head><body>ok</body></html>",
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      ),
  };
  const baseEnv = { ...f.env, ASSETS: assets };
  const raw = JSON.stringify({
    light: { "--primary": "#0f766e" },
    dark: { "--primary": "#5eead4" },
  });
  const themedEnv = { ...baseEnv, PAGES_THEME_TOKENS: raw };

  const cssRes = await worker.fetch(
    new Request(`${publicOrigin}${DEPLOYMENT_THEME_PATH}`),
    themedEnv,
    { waitUntil() {} },
  );
  assert.equal(cssRes.status, 200);
  assert.equal(cssRes.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(cssRes.headers.get("x-content-type-options"), "nosniff");
  assert.match(await cssRes.text(), /:root\{--primary:#0f766e\}/);

  const postCss = await worker.fetch(
    new Request(`${publicOrigin}${DEPLOYMENT_THEME_PATH}`, { method: "POST" }),
    themedEnv,
    { waitUntil() {} },
  );
  assert.equal(postCss.status, 405);
  assert.equal(postCss.headers.get("allow"), "GET, HEAD");

  const defaultShell = await worker.fetch(new Request(`${publicOrigin}/`), baseEnv, {
    waitUntil() {},
  });
  assert.equal(defaultShell.status, 200);
  assert.doesNotMatch(await defaultShell.text(), /deployment-theme\.css/);

  const themedShell = await worker.fetch(new Request(`${publicOrigin}/`), themedEnv, {
    waitUntil() {},
  });
  assert.equal(themedShell.status, 200);
  assert.match(
    await themedShell.text(),
    /<link rel="stylesheet" href="\/deployment-theme\.css\?v=[0-9a-f]{8}">/,
  );

  const headShell = await worker.fetch(
    new Request(`${publicOrigin}/`, { method: "HEAD" }),
    themedEnv,
    { waitUntil() {} },
  );
  assert.equal(headShell.status, 200);
  assert.equal(await headShell.text(), "");
});

test("deploymentThemeResponse serves CSS for GET/HEAD and rejects other methods", async () => {
  const raw = JSON.stringify({ "--primary": "#0f766e" });
  const getRes = deploymentThemeResponse(
    new Request(`https://example.test${DEPLOYMENT_THEME_PATH}`),
    { PAGES_THEME_TOKENS: raw },
  );
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await getRes.text(), ":root{--primary:#0f766e}");

  const headRes = deploymentThemeResponse(
    new Request(`https://example.test${DEPLOYMENT_THEME_PATH}`, { method: "HEAD" }),
    { PAGES_THEME_TOKENS: raw },
  );
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), "");

  const postRes = deploymentThemeResponse(
    new Request(`https://example.test${DEPLOYMENT_THEME_PATH}`, { method: "POST" }),
    { PAGES_THEME_TOKENS: raw },
  );
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get("allow"), "GET, HEAD");
});
