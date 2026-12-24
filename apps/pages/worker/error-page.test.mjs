import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./index.ts";
import { BRAND_MARK_HTML, FAVICON_LINK } from "../shared/brand-mark.ts";
import { PRODUCT_NAME, tabTitle } from "../shared/product.ts";

const ORIGIN = "https://pages.invalid";
const CTX = { waitUntil() {} };
const EXPECTED_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'";

function stsBinding(result) {
  return {
    async getBundle() {
      return result;
    },
  };
}

function assertSelfContainedHtml(response, body, { status, title, retryAfter = null }) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("vary"), "Accept, Sec-Fetch-Mode");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("content-security-policy"), EXPECTED_CSP);
  assert.equal(response.headers.get("retry-after"), retryAfter);

  assert.ok(body.includes(`<title>${tabTitle(title)}</title>`));
  assert.ok(body.includes(`<h1>${title}</h1>`));
  assert.ok(body.includes(FAVICON_LINK));
  assert.ok(body.includes(BRAND_MARK_HTML));
  assert.ok(body.includes(PRODUCT_NAME));
  assert.ok(body.includes(`<a class="primary" href="">Try again</a>`));
  assert.ok(body.includes("<style>"));
  assert.ok(body.includes("prefers-color-scheme: dark"));

  assert.equal(/<link[^>]+rel=["']?stylesheet/i.test(body), false);
  assert.equal(/<script\b/i.test(body), false);
  assert.equal(body.includes("/assets/"), false);
}

test("browser navigations to / and /p/... get self-contained 500 HTML when STS denies secrets", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: ORIGIN,
    STS: stsBinding({ status: "denied", reason: "identity_rejected" }),
  };

  for (const [path, headers] of [
    ["/", { "sec-fetch-mode": "navigate" }],
    ["/p/some-id", { "sec-fetch-mode": "navigate" }],
    ["/", { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" }],
    ["/p/some-id", { accept: "text/html" }],
  ]) {
    const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { headers }), env, CTX);
    const body = await response.text();
    assertSelfContainedHtml(response, body, {
      status: 500,
      title: "Pages is unavailable right now",
    });
    assert.equal(body.includes("identity_rejected"), false);
  }
});

test("browser navigations get self-contained 503 HTML with Retry-After when secrets are unavailable", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: ORIGIN,
    STS: stsBinding({ status: "unavailable", reason: "internal", retryAfterSeconds: 45 }),
  };

  for (const path of ["/", "/p/some-id"]) {
    const response = await worker.fetch(
      new Request(`${ORIGIN}${path}`, { headers: { "sec-fetch-mode": "navigate" } }),
      env,
      CTX,
    );
    const body = await response.text();
    assertSelfContainedHtml(response, body, {
      status: 503,
      title: "Pages is temporarily unavailable",
      retryAfter: "45",
    });
  }

  const head = await worker.fetch(
    new Request(`${ORIGIN}/p/some-id`, {
      method: "HEAD",
      headers: { accept: "text/html" },
    }),
    env,
    CTX,
  );
  assert.equal(head.status, 503);
  assert.equal(head.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(head.headers.get("retry-after"), "45");
  assert.equal(head.headers.get("vary"), "Accept, Sec-Fetch-Mode");
  assert.equal(await head.text(), "");
});

test("browser navigations get self-contained 500 HTML for sessionKeysFailure without leaking secrets", async (t) => {
  t.mock.method(console, "error", () => {});
  const leakedSecret = "short-secret-value-never-show";
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: ORIGIN,
    NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({
      active: "k1",
      keys: { k1: leakedSecret },
    }),
  };

  const response = await worker.fetch(
    new Request(`${ORIGIN}/p/some-id`, { headers: { "sec-fetch-mode": "navigate" } }),
    env,
    CTX,
  );
  const body = await response.text();
  assertSelfContainedHtml(response, body, {
    status: 500,
    title: "Pages is unavailable right now",
  });
  assert.equal(body.includes(leakedSecret), false);
  assert.equal(body.includes("NOTEBOOK_CLOUD_APP_SESSION_KEYS"), false);
});

test("browser navigations get self-contained 500 HTML for authsuConfigFailure", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: ORIGIN,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "a".repeat(32),
    PAGES_AUTHSU_URL: "https://auth.example.test",
    PAGES_AUTHSU_RESOURCE: "https://elsewhere.example.test",
  };

  const response = await worker.fetch(
    new Request(`${ORIGIN}/`, { headers: { accept: "text/html" } }),
    env,
    CTX,
  );
  const body = await response.text();
  assertSelfContainedHtml(response, body, {
    status: 500,
    title: "Pages is unavailable right now",
  });
  assert.equal(body.includes("PAGES_AUTHSU_RESOURCE"), false);
  assert.equal(body.includes("elsewhere.example.test"), false);
});

test("excluded routes, non-GET/HEAD methods, Authorization, and non-HTML requests keep JSON", async (t) => {
  t.mock.method(console, "error", () => {});
  const misconfiguredEnv = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: ORIGIN,
    STS: stsBinding({ status: "denied", reason: "identity_rejected" }),
  };
  const unavailableEnv = {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: ORIGIN,
    STS: stsBinding({ status: "unavailable", reason: "internal", retryAfterSeconds: 30 }),
  };

  const jsonCases = [
    new Request(`${ORIGIN}/health`, {
      headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
    }),
    new Request(`${ORIGIN}/api/pages`, {
      headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
    }),
    new Request(`${ORIGIN}/api/auth/login`, {
      headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
    }),
    new Request(`${ORIGIN}/mcp`, {
      headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
    }),
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource`, {
      headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
    }),
    new Request(`${ORIGIN}/`, {
      method: "POST",
      headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
    }),
    new Request(`${ORIGIN}/p/some-id`, {
      headers: {
        "sec-fetch-mode": "navigate",
        accept: "text/html",
        authorization: "Bearer token",
      },
    }),
    new Request(`${ORIGIN}/p/some-id`, {
      headers: { "sec-fetch-mode": "cors", accept: "text/html" },
    }),
    new Request(`${ORIGIN}/p/some-id`, {
      headers: { accept: "application/json" },
    }),
    new Request(`${ORIGIN}/p/some-id`, {
      headers: { accept: "*/*" },
    }),
    new Request(`${ORIGIN}/p/some-id`),
  ];

  for (const request of jsonCases) {
    const res500 = await worker.fetch(request.clone(), misconfiguredEnv, CTX);
    assert.equal(res500.status, 500, request.url);
    assert.match(res500.headers.get("content-type") ?? "", /^application\/json/i);
    assert.equal(res500.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res500.json(), {
      error: "Pages is misconfigured",
      code: "server_misconfigured",
    });

    const res503 = await worker.fetch(request.clone(), unavailableEnv, CTX);
    assert.equal(res503.status, 503, request.url);
    assert.match(res503.headers.get("content-type") ?? "", /^application\/json/i);
    assert.equal(res503.headers.get("cache-control"), "no-store");
    assert.equal(res503.headers.get("retry-after"), "30");
    assert.deepEqual(await res503.json(), {
      error: "Pages is temporarily unavailable",
      code: "secrets_unavailable",
      retryable: true,
      retry_after_ms: 30000,
    });
  }
});
