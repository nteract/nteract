import assert from "node:assert/strict";
import test from "node:test";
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
    compileDeploymentThemeCss(
      JSON.stringify({
        "--primary": "#1a56db",
        "--radius": "0.5rem",
        "--output-document-font": '"Newsreader", Georgia, serif',
        "--shadow-popover": "0 8px 24px rgb(0 0 0 / 16%)",
        "--warning": "#b45309",
        "--success": "#15803d",
      }),
    ),
    ':root{--primary:#1a56db;--radius:0.5rem;--output-document-font:"Newsreader", Georgia, serif;--shadow-popover:0 8px 24px rgb(0 0 0 / 16%);--warning:#b45309;--success:#15803d}',
  );

  assert.equal(
    compileDeploymentThemeCss(
      JSON.stringify({
        light: { "--primary": "#1a56db", "--background": "#fcfcfa" },
        dark: {
          "--primary": "#60a5fa",
          "--background": "#101216",
          "--border": "oklch(1 0 0 / 12%)",
        },
      }),
    ),
    ':root{--primary:#1a56db;--background:#fcfcfa}\n:root.dark,[data-theme="dark"]{--primary:#60a5fa;--background:#101216;--border:oklch(1 0 0 / 12%)}',
  );
});

test("compileDeploymentThemeCss rejects unknown tokens and CSS injection payloads", () => {
  const css = compileDeploymentThemeCss(
    JSON.stringify({
      "--unknown-token": "red",
      "--surface": "#fff",
      "--primary": "#111; } body { display: none",
      "--background": "url(https://evil.example/a.png)",
      "--card": "-webkit-image-set(url(x.png) 1x)",
      "--popover": "rgb(0 0 0 / 12%) /* break */",
      "--foreground": "\\75rl(x)",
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
  const injected = await injectDeploymentTheme(original, raw);
  assert.equal(injected.headers.get("content-length"), null);
  assert.equal(
    await injected.text(),
    `<html><head><title>x</title>${link}</head><body>ok</body></html>`,
  );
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
