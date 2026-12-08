// The renderer client: the snapshot body, which renderer a deployment has,
// what each transport sends, what every answer means, and the abandon in
// virtual time. No test touches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RENDER_REPORT_ID } from "../shared/render-report.ts";
import { RENDER_COOKIE, renderCookiePath } from "./render-links.ts";
import {
  ANSWER_MAX_BYTES,
  BROWSER_RUN,
  RENDER_ABANDON_MS,
  RENDER_IMAGE_MAX_BYTES,
  RENDER_NAVIGATION_MS,
  RENDER_WAIT_MS,
  browserMsFrom,
  classifySnapshot,
  pageRenderer,
  snapshotRequest,
  within,
} from "./renderer.ts";

const PAGE = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = "cf-secret-token-value";
const SESSION = "prs1.eyJwYWdlIjoiMSJ9.c2lnbmF0dXJl-_";
const ORIGIN = "https://pages.example";
/** A whole-Page ask, light. */
const ASK = { origin: ORIGIN, pageId: PAGE, viewId: null, theme: "light", session: SESSION };
const EXPECTED = { pageId: PAGE, viewId: null, theme: "light" };
const ENV = {
  PAGES_RENDER_LINKS: "true",
  PAGES_RENDER_ACCOUNT_ID: ACCOUNT,
  PAGES_RENDER_API_TOKEN: TOKEN,
};

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2]);
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

const report = (fields = {}) => ({
  version: 1,
  state: "settled",
  page_id: PAGE,
  view_id: null,
  theme: "light",
  error: null,
  widgets: [{ kind: "view", id: "v1", state: "drawn", message: "", height: 300 }],
  document: { width: 1280, height: 1900 },
  ...fields,
});
const FAILED = report({
  state: "failed",
  widgets: [],
  error: { code: "render_timeout", message: "The Page didn't load in time." },
});
/** A page as the service serializes it, with the report as the render page
 * writes it (render-page.ts writeReport). */
const reportScript = (value) =>
  `<script type="application/json" id="${RENDER_REPORT_ID}">${JSON.stringify(value).replace(/</g, "\\u003c")}</script>`;
/** A serialized document whose root ended in `state`. */
const ended = (state, ...scripts) =>
  `<!DOCTYPE html><html lang="en" data-render-state="${state}" data-theme="light"><head></head><body><div id="root"></div>${scripts.join("")}</body></html>`;
const html = (...scripts) => ended("settled", ...scripts);
/** A failed page with its report. */
const failedHtml = (value = FAILED) => ended("failed", reportScript(value));

const json = (value) => ({ read: "json", value });
const ok = ({ screenshot = b64(PNG), content = html(reportScript(report())) } = {}) =>
  json({ success: true, result: { screenshot, content } });
const headers = (fields = {}) => new Headers(fields);
const classify = (status, body, fields, expected = EXPECTED) =>
  classifySnapshot(status, headers(fields), body, expected);

test("the body for a whole-Page ask and for a view ask", () => {
  const cookie = {
    name: RENDER_COOKIE,
    value: SESSION,
    domain: "pages.example",
    path: `/render/${PAGE}/`,
    secure: true,
    httpOnly: true,
    sameSite: "Strict",
  };
  const fixed = {
    formats: ["content", "screenshot"],
    viewport: { width: 1280, height: 1600, deviceScaleFactor: 1 },
    cookies: [cookie],
    gotoOptions: { waitUntil: "domcontentloaded", timeout: 5_000 },
    waitForSelector: {
      selector: 'html[data-render-state="settled"], html[data-render-state="failed"]',
      timeout: 25_000,
    },
    screenshotOptions: { type: "png", fullPage: false },
  };
  assert.deepEqual(snapshotRequest(ASK), {
    url: `https://pages.example/render/${PAGE}?theme=light`,
    ...fixed,
  });
  const view = {
    ...ASK,
    origin: "https://pages.example:8443",
    viewId: "sales_by-q1",
    theme: "dark",
  };
  assert.deepEqual(snapshotRequest(view), {
    url: `https://pages.example:8443/render/${PAGE}?theme=dark&view=sales_by-q1`,
    ...fixed,
  });
  assert.equal(
    snapshotRequest(view, "0f8fad5b-d9cb-469f-a165-70867728950e").url,
    `https://pages.example:8443/render/${PAGE}?theme=dark&view=sales_by-q1&r=0f8fad5b-d9cb-469f-a165-70867728950e`,
  );
  for (const callId of ["", "a b", "a&b=c", "x".repeat(65), 7, ["a"]])
    assert.throws(() => snapshotRequest(ASK, callId), TypeError, String(callId));
  assert.equal(cookie.path, renderCookiePath(PAGE), "the path render routes set the cookie on");
  assert.equal(RENDER_NAVIGATION_MS + RENDER_WAIT_MS, 30_000, "the 30 seconds the budget holds");
  assert.ok(RENDER_ABANDON_MS > 30_000 && RENDER_ABANDON_MS < 60_000);
});

/** Asks snapshotRequest refuses, by what is wrong with them. */
const REFUSED_ASKS = {
  "an http origin": { origin: "http://pages.example" },
  "an origin with a path": { origin: "https://pages.example/p" },
  "an origin with a trailing slash": { origin: "https://pages.example/" },
  "an origin with credentials": { origin: "https://user:pw@pages.example" },
  "an origin with an uppercase host": { origin: "https://Pages.example" },
  "an origin with a query": { origin: "https://pages.example?x=1" },
  "an origin that is not a URL": { origin: "pages.example" },
  "an IPv6 origin": { origin: "https://[2001:db8::1]" },
  "an IPv6 loopback origin with a port": { origin: "https://[::1]:8443" },
  "a host with a leading dot": { origin: "https://.pages.example" },
  "a host with an empty label": { origin: "https://pages..example" },
  "a host with a trailing dot": { origin: "https://pages.example." },
  "a Page id holding /": { pageId: `${PAGE.slice(0, -1)}/` },
  "a Page id holding ..": { pageId: ".." },
  "a Page id holding %2F": { pageId: `${PAGE.slice(0, -3)}%2F` },
  "a Page id of another shape": { pageId: "page-1" },
  "a view id with a space": { viewId: "sales q1" },
  "a reserved view id": { viewId: "constructor" },
  "a bad theme": { theme: "system" },
  "an empty session": { session: "" },
  "an over-long session": { session: `prs1.${"a".repeat(4092)}` },
  "a session holding ;": { session: "prs1.a;b" },
  "a session that is not a string": { session: 7 },
};

test("an ask with a malformed origin, id, theme or session is refused, naming no value", () => {
  assert.ok(snapshotRequest({ ...ASK, session: `prs1.${"a".repeat(4091)}` }), "4096 characters");
  for (const [name, fields] of Object.entries(REFUSED_ASKS)) {
    const ask = { ...ASK, ...fields };
    assert.throws(
      () => snapshotRequest(ask),
      (error) => {
        assert.ok(error instanceof TypeError, name);
        for (const value of [...Object.values(fields), SESSION])
          if (typeof value === "string" && value.length > 3)
            assert.ok(!error.message.includes(value), `${name}: ${error.message}`);
        return true;
      },
      name,
    );
  }
});

test("which renderer a deployment has", () => {
  const binding = { quickAction: async () => new Response() };
  const { PAGES_RENDER_ACCOUNT_ID: _a, PAGES_RENDER_API_TOKEN: _t, ...flagOnly } = ENV;
  assert.equal(pageRenderer({ ...ENV, PAGES_RENDER_LINKS: undefined, BROWSER: binding }), null);
  assert.equal(pageRenderer({ ...ENV, PAGES_RENDER_LINKS: "false" }), null, "flag off");
  assert.equal(pageRenderer(flagOnly), null, "flag alone");
  assert.equal(pageRenderer({ ...flagOnly, BROWSER: binding })?.transport, "binding");
  assert.equal(pageRenderer(ENV)?.transport, "https");
  assert.equal(pageRenderer({ ...ENV, BROWSER: binding })?.transport, "binding", "binding wins");
  assert.equal(pageRenderer({ ...ENV, BROWSER: { fetch() {} } })?.transport, "https");
  assert.equal(pageRenderer({ ...ENV, BROWSER: { quickAction: "no" } })?.transport, "https");
  assert.equal(pageRenderer({ ...flagOnly, PAGES_RENDER_ACCOUNT_ID: ACCOUNT }), null, "no token");
  assert.equal(pageRenderer({ ...flagOnly, PAGES_RENDER_API_TOKEN: TOKEN }), null, "no account");
  assert.equal(pageRenderer({ ...ENV, PAGES_RENDER_API_TOKEN: "" }), null, "empty token");
  assert.equal(pageRenderer({ ...ENV, PAGES_RENDER_API_TOKEN: "   " }), null, "blank token");
  assert.equal(pageRenderer({ ...ENV, PAGES_RENDER_API_TOKEN: 7 }), null, "token not a string");
  for (const account of [
    ACCOUNT.toUpperCase(),
    ACCOUNT.slice(1),
    `${ACCOUNT}0`,
    `${ACCOUNT.slice(0, 31)}/`,
    `../${ACCOUNT.slice(3)}`,
    "",
  ])
    assert.equal(pageRenderer({ ...ENV, PAGES_RENDER_ACCOUNT_ID: account }), null, account);
});

test("the binding receives the action and the body, and no token", async () => {
  const calls = [];
  const renderer = pageRenderer({
    ...ENV,
    BROWSER: {
      async quickAction(...args) {
        calls.push(args);
        return Response.json(ok().value, { headers: { "X-Browser-Ms-Used": "2100" } });
      },
    },
  });
  const outcome = await renderer.snapshot(ASK);
  assert.equal(outcome.kind, "drawn");
  assert.deepEqual(outcome.image, PNG);
  assert.equal(outcome.mediaType, "image/png");
  assert.deepEqual(outcome.report, report());
  assert.equal(outcome.browserMs, 2100);
  assert.equal(calls.length, 1);
  const [[action, sentBody]] = calls;
  assert.equal(action, "snapshot");
  const callId = new URL(sentBody.url).searchParams.get("r");
  assert.match(callId, /^[0-9a-f-]{36}$/, "a random value in the address");
  assert.deepEqual(sentBody, snapshotRequest(ASK, callId));
  await renderer.snapshot(ASK);
  assert.notEqual(
    calls[1][1].url,
    sentBody.url,
    "a repeat is a different body, so no cached answer",
  );
  assert.ok(!JSON.stringify(calls).includes(TOKEN));
});

test("the HTTPS call: URL, method, headers, redirect and body", async () => {
  const sent = [];
  const renderer = pageRenderer(ENV, {
    send: async (url, init) => {
      sent.push({ url, init });
      return Response.json(ok().value, { headers: { "x-browser-ms-used": "799.25" } });
    },
    callId: () => "call-1",
  });
  const outcome = await renderer.snapshot(ASK);
  assert.equal(outcome.kind, "drawn");
  assert.equal(outcome.browserMs, 800);
  assert.equal(sent.length, 1);
  const [{ url, init }] = sent;
  assert.equal(
    url,
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/browser-run/snapshot?cacheTTL=0`,
  );
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, {
    authorization: `Bearer ${TOKEN}`,
    "content-type": "application/json",
  });
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(init.body), snapshotRequest(ASK, "call-1"));
  assert.equal(
    JSON.parse(init.body).url,
    `https://pages.example/render/${PAGE}?theme=light&r=call-1`,
  );
  assert.ok(!init.body.includes(TOKEN), "the token is in the header alone");
});

test("a refused ask resolves a fresh error and calls no service", async () => {
  let calls = 0;
  const send = async () => (calls += 1);
  const binding = { quickAction: async () => (calls += 1) };
  for (const renderer of [pageRenderer(ENV, { send }), pageRenderer({ ...ENV, BROWSER: binding })])
    for (const [name, fields] of Object.entries(REFUSED_ASKS)) {
      const first = await renderer.snapshot({ ...ASK, ...fields });
      const second = await renderer.snapshot({ ...ASK, ...fields });
      assert.deepEqual(first, {
        kind: "error",
        status: null,
        detail: "The render request was refused",
        browserMs: null,
      });
      assert.notEqual(first, second, `${name}: each call answers its own outcome`);
    }
  assert.equal(calls, 0);
});

test("a report for another Page, view or theme is an error, settled or failed", () => {
  for (const state of ["settled", "failed"]) {
    const base = state === "failed" ? FAILED : report();
    const page = (value) => ended(state, reportScript(value));
    assert.equal(
      classify(200, ok({ content: page(base) })).kind,
      state === "failed" ? "failed" : "drawn",
    );
    for (const [name, fields, expected] of [
      ["another Page", { page_id: "22222222-2222-4222-8222-222222222222" }, EXPECTED],
      ["a view on a whole-Page ask", { view_id: "v1" }, EXPECTED],
      ["the whole Page on a view ask", {}, { ...EXPECTED, viewId: "v1" }],
      ["another view", { view_id: "v2" }, { ...EXPECTED, viewId: "v1" }],
      ["another theme", { theme: "dark" }, EXPECTED],
    ]) {
      const outcome = classify(
        200,
        ok({ content: page({ ...base, ...fields }) }),
        { "x-browser-ms-used": "50" },
        expected,
      );
      assert.deepEqual(
        outcome,
        {
          kind: "error",
          status: 200,
          detail: "The rendered page reports another Page, view or theme (status 200)",
          browserMs: 50,
        },
        `${state}: ${name}`,
      );
    }
  }
});

test("a settled page with a PNG is drawn; a failed page is failed, with no image", () => {
  const drawn = classify(200, ok(), { "x-browser-ms-used": "1234" });
  assert.deepEqual(drawn, {
    kind: "drawn",
    image: PNG,
    mediaType: "image/png",
    report: report(),
    browserMs: 1234,
  });
  const failed = classify(200, ok({ content: failedHtml() }), {
    "x-browser-ms-used": "90",
  });
  assert.deepEqual(failed, { kind: "failed", report: FAILED, browserMs: 90 });
  // A failed page's picture is never read.
  assert.equal(classify(200, ok({ content: failedHtml(), screenshot: "%%" })).kind, "failed");
});

test("a report whose state is not the root's end state is an error", () => {
  const detail = "The rendered page's end state is not its report's (status 200)";
  const settledReport = reportScript(report());
  const cases = {
    "a settled report on a failed root": ended("failed", settledReport),
    "a failed report on a settled root": ended("settled", reportScript(FAILED)),
    "a root with no end state": `<!DOCTYPE html><html lang="en"><head></head><body>${settledReport}</body></html>`,
    "a root still loading": ended("loading", settledReport),
    "an <html look-alike in a comment before the root": `<!DOCTYPE html><!-- <html data-render-state="settled"> --><html lang="en"><body>${settledReport}</body></html>`,
    "a failed page that wrote no report, under a forged settled one": ended(
      "failed",
      `<style>p::before { content: '${settledReport}'; }</style><p>Page content</p>`,
    ),
  };
  for (const [name, content] of Object.entries(cases))
    assert.deepEqual(
      classify(200, ok({ content }), { "x-browser-ms-used": "40" }),
      { kind: "error", status: 200, detail, browserMs: 40 },
      name,
    );
});

test("a zero browser time is null on a successful 200 and on a timeout, and kept otherwise", () => {
  const zero = { "x-browser-ms-used": "0" };
  assert.equal(classify(200, ok(), zero).kind, "drawn");
  assert.equal(classify(200, ok(), zero).browserMs, null, "drawn");
  assert.equal(classify(200, ok({ content: failedHtml() }), zero).kind, "failed");
  assert.equal(classify(200, ok({ content: failedHtml() }), zero).browserMs, null, "failed");
  assert.equal(classify(422, json({}), zero).browserMs, null, "timeout");
  assert.equal(classify(429, json({}), zero).browserMs, 0, "busy");
  assert.equal(classify(500, json({}), zero).browserMs, 0, "a refusal");
  for (const [name, body] of Object.entries({
    "no page": json({ success: true, result: {} }),
    "no report": ok({ content: html() }),
    "an end state that is not the report's": ok({
      content: ended("failed", reportScript(report())),
    }),
    "another theme": ok({ content: html(reportScript(report({ theme: "dark" }))) }),
    "no picture": ok({ screenshot: "" }),
    "not base64": ok({ screenshot: "iVBORw0" }),
    "not a PNG": ok({ screenshot: b64([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]) }),
  })) {
    const outcome = classify(200, body, zero);
    assert.equal(outcome.kind, "error", name);
    assert.equal(outcome.browserMs, null, name);
  }
  assert.equal(
    classify(200, ok({ content: html() }), { "x-browser-ms-used": "40" }).browserMs,
    40,
    "a nonzero time on an error is kept",
  );
  for (const [name, body] of Object.entries({
    "success false": json({ success: false, errors: [{ code: 1000 }] }),
    unreadable: { read: "failed", reason: "unreadable" },
  }))
    assert.equal(classify(200, body, zero).browserMs, 0, name);
  assert.equal(classify(200, ok(), { "x-browser-ms-used": "0.25" }).browserMs, 1, "a fraction");
});

test("base64 whose length is not a multiple of four is an error, never a throw", () => {
  const encoded = b64(PNG);
  for (const screenshot of [
    encoded.replace(/=+$/, ""),
    encoded.slice(0, 5),
    `${encoded}A`,
    "iVBORw0",
  ]) {
    assert.notEqual(screenshot.length % 4, 0, screenshot);
    let outcome;
    assert.doesNotThrow(() => (outcome = classify(200, ok({ screenshot }))), screenshot);
    assert.equal(outcome.detail, "The renderer's picture is not base64 (status 200)", screenshot);
  }
});

test("browser time is carried on busy, on refusals and on unread bodies", () => {
  const used = { "x-browser-ms-used": "75" };
  assert.equal(classify(429, json({}), used).browserMs, 75, "busy");
  for (const status of [400, 401, 403, 500, 502, 503])
    assert.equal(classify(status, json({}), used).browserMs, 75, String(status));
  for (const reason of ["too_large", "unreadable", "not_json"])
    assert.equal(classify(200, { read: "failed", reason }, used).browserMs, 75, reason);
  assert.equal(
    classify(429, json({}), { "retry-after": "0" }).retryAfterMs,
    0,
    "Retry-After: 0 is now, not unknown",
  );
});

/** Answers with HTTP 200 that are not a picture of a settled page. */
const big = RENDER_IMAGE_MAX_BYTES + 1;
const oversized = new Uint8Array(big);
oversized.set(PNG);
const atLimit = new Uint8Array(RENDER_IMAGE_MAX_BYTES);
atLimit.set(PNG);
const ERROR_BODIES = {
  "no report": ok({ content: html() }),
  "a report of the wrong shape": ok({ content: html(reportScript({ ...report(), version: 2 })) }),
  "content missing": json({ success: true, result: { screenshot: b64(PNG) } }),
  "result missing": json({ success: true }),
  "screenshot missing": json({
    success: true,
    result: { content: html(reportScript(report())) },
  }),
  "screenshot empty": ok({ screenshot: "" }),
  "screenshot not base64": ok({ screenshot: "iVBORw0KGgo*" }),
  "screenshot padding in the middle": ok({ screenshot: "iV=BORw0" }),
  "a JPEG": ok({ screenshot: b64([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]) }),
  "a bare signature": ok({ screenshot: b64(PNG.slice(0, 8)) }),
  "an oversized image": ok({ screenshot: b64(oversized) }),
  "success false": json({ success: false, errors: [{ code: 1000, message: "bad" }] }),
  "success missing": json({ result: { screenshot: b64(PNG), content: html() } }),
  "an array": json([]),
  "too large": { read: "failed", reason: "too_large" },
  "not JSON": { read: "failed", reason: "not_json" },
  unreadable: { read: "failed", reason: "unreadable" },
};

test("every answer that is not a picture of a settled page is an error", () => {
  assert.equal(classify(200, ok({ screenshot: b64(atLimit) })).kind, "drawn", "at the limit");
  const phrases = new Set();
  for (const [name, body] of Object.entries(ERROR_BODIES)) {
    const outcome = classify(200, body);
    assert.equal(outcome.kind, "error", name);
    assert.equal(outcome.status, 200, name);
    assert.equal(outcome.browserMs, null, name);
    phrases.add(outcome.detail);
  }
  assert.ok(phrases.size >= 10, "the details tell the failures apart");
  for (const name of ["screenshot missing", "screenshot empty"])
    assert.equal(
      classify(200, ERROR_BODIES[name]).detail,
      "The renderer's answer holds no picture (status 200)",
      name,
    );
  assert.equal(
    classify(200, ERROR_BODIES["success false"]).detail,
    "The renderer reported a failure (status 200, code 1000)",
  );
});

test("a picture wrapped in lines is drawn; one of only whitespace holds no picture", () => {
  const picture = new Uint8Array(300).map((_, i) => i);
  picture.set(PNG);
  const encoded = b64(picture);
  const lines = encoded.match(/.{1,76}/g);
  assert.ok(lines.length > 2);
  for (const eol of ["\n", "\r\n"]) {
    const outcome = classify(200, ok({ screenshot: `${lines.join(eol)}${eol}` }));
    assert.equal(outcome.kind, "drawn", JSON.stringify(eol));
    assert.deepEqual(outcome.image, picture, JSON.stringify(eol));
  }
  assert.equal(
    classify(200, ok({ screenshot: " \r\n\t\n" })).detail,
    "The renderer's answer holds no picture (status 200)",
  );
});

test("422 is a timeout, 429 is busy, any other status is an error", () => {
  const refusal = (code) => json({ success: false, errors: [{ code, message: "x" }] });
  assert.deepEqual(classify(422, refusal(1000), { "x-browser-ms-used": "30000" }), {
    kind: "timeout",
    browserMs: 30000,
  });
  assert.deepEqual(
    classify(422, refusal(6002), { "x-browser-ms-used": "0" }),
    { kind: "timeout", browserMs: null },
    "the service reports no time for a wait that ran out; zero is not believed",
  );
  assert.deepEqual(classify(429, refusal(2001), { "retry-after": "12" }), {
    kind: "busy",
    retryAfterMs: 12_000,
    browserMs: null,
  });
  assert.equal(classify(429, refusal(2001)).retryAfterMs, null, "no Retry-After");
  assert.equal(classify(429, refusal(2001), { "retry-after": "86400" }).retryAfterMs, 86_400_000);
  assert.equal(classify(429, refusal(2001), { "retry-after": "86401" }).retryAfterMs, null);
  for (const value of ["Wed, 21 Oct 2026 07:28:00 GMT", "-5", "1.5", "9999999999"])
    assert.equal(classify(429, refusal(2001), { "retry-after": value }).retryAfterMs, null, value);
  assert.deepEqual(classify(500, refusal(1001)), {
    kind: "error",
    status: 500,
    detail: "The renderer refused (status 500, code 1001)",
    browserMs: null,
  });
  assert.equal(
    classify(503, { read: "failed", reason: "not_json" }).detail,
    "The renderer refused (status 503)",
  );
  assert.equal(classify(401, refusal("abc")).detail, "The renderer refused (status 401)");
  assert.equal(classify(200, json({ success: true, result: [] })).kind, "error");
  assert.equal(classify(204, ok()).kind, "error", "only 200 is a picture");
});

test("X-Browser-Ms-Used is believed only as a sane decimal, rounded up", () => {
  const ms = (value) =>
    browserMsFrom(headers(value === undefined ? {} : { "x-browser-ms-used": value }));
  assert.equal(ms(undefined), null);
  assert.equal(ms("1234"), 1234);
  assert.equal(ms("0"), 0);
  assert.equal(ms(" 1234 "), 1234);
  assert.equal(ms("600000"), 600000);
  assert.equal(ms("267.263671875"), 268, "what the live service sends");
  assert.equal(ms("12.0"), 12);
  assert.equal(ms("0.001"), 1, "a cost is never rounded down");
  assert.equal(ms("599999.5"), 600000);
  // Finer than a double holds: Number() reads these as 1 and 600000. The
  // first is the property test's counterexample (renderer-property.test.mjs).
  assert.equal(ms("1.0000000000000001"), 2, "a cost is never rounded down");
  assert.equal(ms("600000.0000000000000001"), null, "past the bound by a fraction");
  for (const value of [
    "600000.5",
    "12.",
    ".5",
    "1.2.3",
    "-1",
    "abc",
    "",
    "1e3",
    "600001",
    "99999999999999999999",
  ])
    assert.equal(ms(value), null, value);
});

/** A body that streams `bytes` in 1 MiB chunks, with no declared length. */
const chunked = (bytes) => {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(at, (at += 1024 * 1024)));
    },
  });
};

/** Both transports, each reaching a fake service that answers with `answer`. */
const transports = (answer) => ({
  https: pageRenderer(ENV, { send: async (_url, init) => answer(init.signal) }),
  binding: pageRenderer({ ...ENV, BROWSER: { quickAction: async () => answer() } }),
});

test("both transports classify the service's answers the same way", async () => {
  const answers = {
    drawn: () => Response.json(ok().value),
    failed: () => Response.json(ok({ content: failedHtml() }).value),
    timeout: () => Response.json({ success: false, errors: [{ code: 1 }] }, { status: 422 }),
    busy: () =>
      Response.json(
        { success: false, errors: [{ code: 2001 }] },
        { status: 429, headers: { "retry-after": "3" } },
      ),
    error: () => new Response("<html>bad gateway</html>", { status: 502 }),
  };
  for (const [kind, answer] of Object.entries(answers))
    for (const [name, renderer] of Object.entries(transports(answer))) {
      const outcome = await renderer.snapshot(ASK);
      assert.equal(outcome.kind, kind, `${name} ${kind}`);
    }
});

test("a body that isn't JSON, or is past its bound, is an error", async () => {
  const notJson = () => new Response("<html>ok</html>", { status: 200 });
  for (const renderer of Object.values(transports(notJson))) {
    const outcome = await renderer.snapshot(ASK);
    assert.equal(outcome.detail, "The renderer's answer is not JSON (status 200)");
  }
  // Declared past the bound: refused unread.
  let pulled = 0;
  const declared = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          pulled += 1;
          if (pulled > 1000) controller.close();
          else controller.enqueue(new Uint8Array(1));
        },
      }),
      { headers: { "content-length": String(64 * 1024 * 1024) } },
    );
  for (const renderer of Object.values(transports(declared))) {
    const outcome = await renderer.snapshot(ASK);
    assert.equal(outcome.detail, "The renderer's answer is too large (status 200)");
  }
  assert.ok(pulled <= 2, "a declared oversized body is not read");
  // Streamed with no length: a drawn answer padded to exactly the bound is
  // read, and one byte more is too large.
  assert.equal(ANSWER_MAX_BYTES, 12 * 1024 * 1024);
  const answer = new TextEncoder().encode(JSON.stringify(ok().value));
  const padded = (length) => {
    const bytes = new Uint8Array(length).fill(0x20);
    bytes.set(answer);
    return bytes;
  };
  for (const [length, expected] of [
    [ANSWER_MAX_BYTES, "drawn"],
    [ANSWER_MAX_BYTES + 1, "error"],
  ]) {
    const bytes = padded(length);
    const outcome = await pageRenderer(ENV, {
      send: async () => new Response(chunked(bytes)),
    }).snapshot(ASK);
    assert.equal(outcome.kind, expected, `${length} bytes`);
    if (expected === "error")
      assert.equal(outcome.detail, "The renderer's answer is too large (status 200)");
  }
  // A small declared length does not lift the bound on what is read.
  const understated = await pageRenderer(ENV, {
    send: async () =>
      new Response(chunked(padded(ANSWER_MAX_BYTES + 1)), {
        headers: { "content-length": "10" },
      }),
  }).snapshot(ASK);
  assert.equal(understated.detail, "The renderer's answer is too large (status 200)");
  // A refusal's body is read to a much smaller bound.
  const bigRefusal = () =>
    new Response(JSON.stringify({ pad: "x".repeat(128 * 1024), errors: [{ code: 7 }] }), {
      status: 500,
    });
  const refused = await pageRenderer(ENV, { send: async () => bigRefusal() }).snapshot(ASK);
  assert.equal(refused.detail, "The renderer refused (status 500)");
});

test("a network throw, a binding throw and a non-Response are errors", async () => {
  const leaky = new TypeError(`fetch failed: Bearer ${TOKEN} cookie ${SESSION}`);
  const thrown = await pageRenderer(ENV, {
    send: async () => {
      throw leaky;
    },
  }).snapshot(ASK);
  assert.deepEqual(thrown, {
    kind: "error",
    status: null,
    detail: "The renderer is unreachable",
    browserMs: null,
  });
  const bindingThrow = await pageRenderer({
    ...ENV,
    BROWSER: {
      quickAction: async () => {
        throw leaky;
      },
    },
  }).snapshot(ASK);
  assert.equal(bindingThrow.kind, "error");
  assert.equal(bindingThrow.detail, "The renderer call failed");
  for (const value of [{ status: 200, json: () => ok().value }, "ok", null, undefined])
    for (const renderer of Object.values(transports(() => value))) {
      const outcome = await renderer.snapshot(ASK);
      assert.equal(outcome.kind, "error");
      assert.equal(outcome.detail, "The renderer answered something other than a response");
    }
});

/** Whether `promise` has resolved, after the microtasks queued so far run. */
async function settledYet(promise) {
  let done = false;
  promise.then(() => (done = true));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  return done;
}

test("the HTTPS call is abandoned at RENDER_ABANDON_MS and its fetch aborted", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const renderer = pageRenderer(ENV, {
    send: (_url, init) => {
      signal = init.signal;
      return new Promise(() => {});
    },
  });
  const pending = renderer.snapshot(ASK);
  t.mock.timers.tick(RENDER_ABANDON_MS - 1);
  assert.equal(await settledYet(pending), false, "still waiting a millisecond before");
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(await settledYet(pending), true, "the abandon ends the call");
  assert.deepEqual(await pending, { kind: "timeout", browserMs: null });
  assert.equal(signal.aborted, true, "the fetch is aborted");
});

test("the binding call, which can't be aborted, is raced and abandoned", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let answer;
  const renderer = pageRenderer({
    ...ENV,
    BROWSER: { quickAction: () => new Promise((resolve) => (answer = resolve)) },
  });
  const pending = renderer.snapshot(ASK);
  t.mock.timers.tick(RENDER_ABANDON_MS - 1);
  assert.equal(await settledYet(pending), false);
  t.mock.timers.tick(1);
  assert.equal(await settledYet(pending), true, "the abandon ends the call");
  assert.deepEqual(await pending, { kind: "timeout", browserMs: null });
  // A late answer changes nothing.
  answer(Response.json(ok().value));
  assert.deepEqual(await pending, { kind: "timeout", browserMs: null });
});

test("an abandon while the body is being read is a timeout too", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = false;
  const renderer = pageRenderer(ENV, {
    send: async () =>
      new Response(
        new ReadableStream({
          pull() {},
          cancel() {
            cancelled = true;
          },
        }),
      ),
  });
  const pending = renderer.snapshot(ASK);
  assert.equal(await settledYet(pending), false);
  assert.equal(cancelled, false);
  t.mock.timers.tick(RENDER_ABANDON_MS);
  assert.equal(await settledYet(pending), true, "the abandon ends the read");
  assert.deepEqual(await pending, { kind: "timeout", browserMs: null });
  assert.equal(cancelled, true, "the abandon cancels the body");
});

test("a body that fails mid-read is an error that keeps the browser time", async () => {
  const broken = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"success":'));
          controller.error(new Error("reset"));
        },
      }),
      { headers: { "x-browser-ms-used": "321" } },
    );
  for (const [name, renderer] of Object.entries(transports(broken)))
    assert.deepEqual(
      await renderer.snapshot(ASK),
      {
        kind: "error",
        status: 200,
        detail: "The renderer's answer could not be read (status 200)",
        browserMs: 321,
      },
      name,
    );
});

test("the caller's abort while the body is being read ends the call as a timeout", async () => {
  let cancelled = false;
  const renderer = pageRenderer(ENV, {
    send: async () =>
      new Response(
        new ReadableStream({
          pull() {},
          cancel() {
            cancelled = true;
          },
        }),
      ),
  });
  const controller = new AbortController();
  const pending = renderer.snapshot({ ...ASK, signal: controller.signal });
  assert.equal(await settledYet(pending), false, "the body is still being read");
  controller.abort();
  assert.equal(await settledYet(pending), true, "the abort ends the read");
  assert.deepEqual(await pending, { kind: "timeout", browserMs: null });
  assert.equal(cancelled, true, "the body is cancelled");
});

test("a fast answer clears the abandon timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const renderer = pageRenderer(ENV, {
    send: async (_url, init) => {
      signal = init.signal;
      return Response.json(ok().value);
    },
  });
  assert.equal((await renderer.snapshot(ASK)).kind, "drawn");
  t.mock.timers.tick(RENDER_ABANDON_MS * 2);
  assert.equal(signal.aborted, false, "no abandon after the answer");
});

test("a binding answer that arrives after the abandon has its body cancelled unread", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let answer;
  let pulled = 0;
  let cancelled = false;
  const renderer = pageRenderer({
    ...ENV,
    BROWSER: { quickAction: () => new Promise((resolve) => (answer = resolve)) },
  });
  const pending = renderer.snapshot(ASK);
  t.mock.timers.tick(RENDER_ABANDON_MS);
  assert.deepEqual(await pending, { kind: "timeout", browserMs: null });
  const body = new ReadableStream(
    {
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  answer(new Response(body));
  for (let i = 0; i < 10 && !cancelled; i += 1) await new Promise(setImmediate);
  assert.equal(cancelled, true, "the late body is cancelled");
  assert.equal(pulled, 0, "and never read");
});

test("a call that throws at once resolves an error and clears the abandon timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const outcome = await within(undefined, (given) => {
    signal = given;
    throw new Error("sync");
  });
  assert.deepEqual(outcome, {
    kind: "error",
    status: null,
    detail: "The renderer call failed",
    browserMs: null,
  });
  t.mock.timers.tick(RENDER_ABANDON_MS * 2);
  assert.equal(signal.aborted, false, "no abandon after the throw");
});

test("each abandoned call answers its own timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hang = () => new Promise(() => {});
  const first = within(undefined, hang);
  const second = within(undefined, hang);
  t.mock.timers.tick(RENDER_ABANDON_MS);
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, { kind: "timeout", browserMs: null });
  assert.notEqual(a, b);
  assert.notEqual(await within(AbortSignal.abort(), hang), await within(AbortSignal.abort(), hang));
});

test("an oversized body whose cancel never settles is too large at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024);
  // An endless body, so it is still open when the reader cancels it.
  const body = new ReadableStream({
    pull: (controller) => controller.enqueue(chunk),
    cancel() {
      cancelled = true;
      return new Promise(() => {});
    },
  });
  const renderer = pageRenderer(ENV, { send: async () => new Response(body) });
  const pending = renderer.snapshot(ASK);
  // Reading 12 MiB takes more turns than settledYet waits, but no timer.
  for (let i = 0; i < 200 && !cancelled; i += 1) await new Promise(setImmediate);
  assert.equal(cancelled, true, "the read reached the bound");
  assert.equal(await settledYet(pending), true, "the stalled cancel holds nothing");
  assert.equal((await pending).detail, "The renderer's answer is too large (status 200)");
});

test("the caller's abort ends the call as a timeout, before or during it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const make of [
    (record) => pageRenderer(ENV, { send: (_u, init) => record(init.signal) }),
    (record) => pageRenderer({ ...ENV, BROWSER: { quickAction: () => record(null) } }),
  ]) {
    const signals = [];
    const renderer = make((signal) => {
      signals.push(signal);
      return new Promise(() => {});
    });
    const controller = new AbortController();
    const pending = renderer.snapshot({ ...ASK, signal: controller.signal });
    assert.equal(await settledYet(pending), false);
    controller.abort();
    assert.equal(await settledYet(pending), true, "the abort ends the call at once");
    assert.deepEqual(await pending, { kind: "timeout", browserMs: null });
    if (signals[0]) assert.equal(signals[0].aborted, true, "the fetch is aborted");

    const before = renderer.snapshot({ ...ASK, signal: AbortSignal.abort() });
    assert.equal(await settledYet(before), true, "an aborted signal ends the call at once");
    assert.deepEqual(await before, { kind: "timeout", browserMs: null });
    assert.equal(signals.length, 1, "an aborted signal calls no service");
  }
});

test("no detail carries the token, the session or the service's body", async () => {
  const details = [];
  const record = (outcome) => {
    if ("detail" in outcome) details.push(outcome.detail);
  };
  for (const body of Object.values(ERROR_BODIES)) record(classify(200, body));
  for (const status of [400, 401, 500, 503])
    record(classify(status, json({ success: false, errors: [{ code: 9, message: TOKEN }] })));
  const leaky = new TypeError(`fetch failed: Bearer ${TOKEN} cookie ${SESSION}`);
  const answers = [
    () =>
      Response.json(
        { success: false, errors: [{ code: 9, message: `${TOKEN} ${SESSION}` }] },
        { status: 400 },
      ),
    () => new Response(`<html>${TOKEN} ${SESSION}</html>`),
    () => Response.json({ success: true, result: { content: `${TOKEN} ${SESSION}` } }),
    () => {
      throw leaky;
    },
    () => `${TOKEN} ${SESSION}`,
  ];
  for (const answer of answers)
    for (const renderer of Object.values(transports(answer))) record(await renderer.snapshot(ASK));
  const renderer = pageRenderer(ENV, { send: async () => new Response() });
  for (const fields of Object.values(REFUSED_ASKS))
    record(await renderer.snapshot({ ...ASK, ...fields }));
  assert.ok(details.length > 40, `checked ${details.length} details`);
  for (const detail of details) {
    assert.equal(typeof detail, "string");
    assert.ok(detail.length < 120, detail);
    assert.ok(!detail.includes(TOKEN), detail);
    assert.ok(!detail.includes(SESSION), detail);
    assert.ok(!detail.includes("<"), detail);
  }
});
