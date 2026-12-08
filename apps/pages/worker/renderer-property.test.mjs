// Property tests for the renderer client (renderer.ts). A Page's content and
// the service's answer are untrusted, and an ask's fields may come from
// anywhere. These check that
//
// - `snapshotRequest` either refuses an ask with a TypeError that names none
//   of its values, or builds a call for exactly the asked origin, Page, view,
//   theme and session: no other address, cookie scope or query key;
// - `classifySnapshot` answers every status, header and body with one of its
//   five outcomes, carries nothing from the body in `detail`, never counts a
//   browser time that can't be true, and answers `drawn` only for a PNG of a
//   page whose root is settled;
// - `browserMsFrom` reads a header as the whole milliseconds at or above its
//   decimal, within its bound, or null.
//
// Run counts and seeds come from test/fuzz-parameters.mjs; each property runs
// ten times PAGES_FUZZ_RUNS (default 50).
import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { fuzzParameters } from "../test/fuzz-parameters.mjs";
import { RENDER_REPORT_ID, rootRenderState } from "../shared/render-report.ts";
import { RENDER_COOKIE } from "./render-links.ts";
import {
  BROWSER_RUN,
  RENDER_IMAGE_MAX_BYTES,
  browserMsFrom,
  classifySnapshot,
  snapshotRequest,
} from "./renderer.ts";

const runs = { ...fuzzParameters, numRuns: fuzzParameters.numRuns * 10 };

/** renderer.ts BROWSER_MS_MAX: the most browser time believed. */
const BROWSER_MS_MAX = 10 * 60 * 1000;
/** Planted in the body, the session and the token; no detail may hold it. */
const MARKER = "Zq7plantedMarker";
const SESSION = `prs1.${MARKER}.c2lnbmF0dXJl`;
const TOKEN = `cf-${MARKER}-token`;
const PAGE = "11111111-1111-4111-8111-111111111111";
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const KINDS = ["drawn", "failed", "timeout", "busy", "error"];

// --- snapshotRequest ---------------------------------------------------------

/** Strings an attacker might put in a URL part. */
const URL_TRICKS = [
  "/../x",
  "?theme=dark",
  "&theme=dark",
  "&r=1",
  "#frag",
  "%2F..%2F",
  "@evil.example",
  "\\evil.example",
  " ",
  "\n",
  "\u0000",
  "é",
];
const trick = fc.constantFrom(...URL_TRICKS);
const withTrick = (base) =>
  fc
    .tuple(base, trick, fc.boolean())
    .map(([value, extra, before]) => (before ? extra + value : value + extra));

const origin = fc.oneof(
  fc.constantFrom(
    "https://pages.example",
    "https://pages.example:8443",
    "https://localhost",
    "https://127.0.0.1",
    "https://[::1]",
    "https://xn--bcher-kva.example",
    "https://bücher.example",
    "https://PAGES.example",
    "https://pages.example:443",
    "https://pages.example.",
    "https://.pages.example",
    "https://a..b",
    "https://pages.example/",
    "https://user@pages.example",
    "https://user:pw@pages.example",
    "https://pages.example?x",
    "https://pages.example#x",
    "http://pages.example",
    "javascript:alert(1)",
    "",
    "https://",
  ),
  fc.domain().map((domain) => `https://${domain}`),
  withTrick(fc.domain().map((domain) => `https://${domain}`)),
  fc.webUrl({ validSchemes: ["https"] }),
  fc.string(),
);
const pageId = fc.oneof(
  { weight: 3, arbitrary: fc.uuid({ version: 4 }) },
  { weight: 1, arbitrary: withTrick(fc.uuid({ version: 4 })) },
  { weight: 1, arbitrary: fc.uuid({ version: 4 }).map((id) => id.toUpperCase()) },
  { weight: 1, arbitrary: fc.string() },
);
const validView = fc.stringMatching(/^[a-z][a-z0-9_-]{0,63}$/);
const viewId = fc.oneof(
  fc.constant(null),
  validView,
  withTrick(validView),
  fc.constantFrom("__proto__", "constructor"),
  fc.string(),
);
const theme = fc.oneof(
  fc.constantFrom("light", "dark"),
  withTrick(fc.constantFrom("light", "dark")),
  fc.string(),
);
const sessionChars = fc.stringMatching(/^[A-Za-z0-9._-]{0,12}$/);
const session = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.tuple(sessionChars, sessionChars).map(([a, b]) => `${a}${MARKER}${b}`),
  },
  {
    weight: 1,
    arbitrary: fc.tuple(fc.string(), fc.string()).map(([a, b]) => `${a}${MARKER}${b}`),
  },
  { weight: 1, arbitrary: withTrick(fc.constant(MARKER)) },
);
const callId = fc.option(
  fc.oneof(fc.uuid(), fc.stringMatching(/^[A-Za-z0-9-]{1,64}$/), withTrick(fc.uuid()), fc.string()),
  { nil: undefined },
);

const BODY_KEYS = [
  "url",
  "formats",
  "viewport",
  "cookies",
  "gotoOptions",
  "waitForSelector",
  "screenshotOptions",
].sort();

test("snapshotRequest refuses an ask or calls exactly the asked origin, Page, view and theme", () => {
  const reached = { built: 0, refused: 0 };
  fc.assert(
    fc.property(
      fc.record({ origin, pageId, viewId, theme, session }, { noNullPrototype: true }),
      callId,
      (ask, call) => {
        let request;
        try {
          request = snapshotRequest(ask, call);
        } catch (error) {
          assert.ok(error instanceof TypeError, String(error));
          assert.ok(!error.message.includes(MARKER), error.message);
          reached.refused += 1;
          return;
        }
        reached.built += 1;
        const url = new URL(request.url);
        assert.equal(url.origin, ask.origin);
        assert.equal(url.pathname, `/render/${ask.pageId}`);
        assert.equal(url.username + url.password + url.hash, "");
        assert.ok(request.url.startsWith(`${ask.origin}/render/${ask.pageId}?`));
        const expected = [
          ["theme", ask.theme],
          ...(ask.viewId === null ? [] : [["view", ask.viewId]]),
          ...(call === undefined ? [] : [["r", call]]),
        ];
        assert.deepEqual([...url.searchParams], expected);
        assert.equal(request.cookies.length, 1);
        const [cookie] = request.cookies;
        assert.deepEqual(cookie, {
          name: RENDER_COOKIE,
          value: ask.session,
          domain: url.hostname,
          path: `/render/${ask.pageId}/`,
          secure: true,
          httpOnly: true,
          sameSite: "Strict",
        });
        const body = JSON.parse(JSON.stringify(request));
        assert.deepEqual(Object.keys(body).sort(), BODY_KEYS);
        assert.deepEqual(body, request);
      },
    ),
    runs,
  );
  assert.ok(reached.built > 0 && reached.refused > 0, JSON.stringify(reached));
});

// --- classifySnapshot ------------------------------------------------------

const status = fc.oneof(
  { weight: 4, arbitrary: fc.constant(200) },
  { weight: 2, arbitrary: fc.constantFrom(BROWSER_RUN.timeoutStatus, BROWSER_RUN.busyStatus) },
  { weight: 1, arbitrary: fc.constantFrom(0, 199, 201, 204, 302, 400, 401, 403, 404, 500, 503) },
  { weight: 1, arbitrary: fc.integer({ min: -1000, max: 1000 }) },
);
const decimal = fc.stringMatching(/^\d{1,10}(\.\d{0,22})?$/);
const headerValue = fc.oneof(
  decimal,
  fc
    .tuple(fc.constantFrom(" ", "\t", ""), decimal, fc.constantFrom(" ", "\t", ""))
    .map((p) => p.join("")),
  fc.constantFrom(
    "0",
    "0.0",
    "600000",
    "600000.0000000000000001",
    "1.0000000000000001",
    "1e3",
    "-1",
    "NaN",
    "",
  ),
  fc.string({ unit: "binary-ascii", maxLength: 12 }),
);
/** Headers from `fields`, leaving out any value Headers refuses. */
function headersOf(fields) {
  const headers = new Headers();
  for (const [name, value] of fields)
    try {
      headers.append(name, value);
    } catch {
      // Not a header value a response can carry.
    }
  return headers;
}
const headers = fc
  .array(
    fc.tuple(
      fc.constantFrom(
        BROWSER_RUN.browserMsHeader,
        "X-Browser-Ms-Used",
        "retry-after",
        "content-type",
      ),
      headerValue,
    ),
    { maxLength: 3 },
  )
  .map(headersOf);

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const reportScript = (value) =>
  `<script type="application/json" id="${RENDER_REPORT_ID}">${JSON.stringify(value).replace(/</g, "\\u003c")}</script>`;
const reportFor = ({ pageId: page_id, viewId: view_id, theme }, state) => ({
  version: 1,
  state,
  page_id,
  view_id,
  theme,
  error: state === "failed" ? { code: "render_failed", message: MARKER } : null,
  widgets: [{ kind: "view", id: "v1", state: "drawn", message: MARKER, height: 1 }],
  document: { width: 1, height: 1 },
});

const expected = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ pageId: PAGE, viewId: null, theme: "light" }) },
  {
    weight: 1,
    arbitrary: fc.record(
      {
        pageId: fc.oneof(fc.constant(PAGE), fc.uuid({ version: 4 })),
        viewId: fc.option(fc.constantFrom("v1", MARKER.toLowerCase())),
        theme: fc.constantFrom("light", "dark"),
      },
      { noNullPrototype: true },
    ),
  },
);
/** A string that may be, or hold, a planted secret. */
const planted = fc.oneof(
  fc.constantFrom(MARKER, SESSION, TOKEN, `${MARKER}<>&"'`),
  fc.string({ maxLength: 8 }).map((s) => `${s}${MARKER}`),
  fc.string({ maxLength: 8 }),
);
const content = (ask) =>
  fc.oneof(
    {
      weight: 4,
      arbitrary: fc
        .tuple(
          fc.constantFrom("settled", "failed", "loading", null),
          fc.constantFrom("settled", "failed", null),
          planted,
          fc.boolean(),
        )
        .map(
          ([root, report, text, forgedFirst]) =>
            `<!DOCTYPE html><html lang="en"${root === null ? "" : ` data-render-state="${root}"`}>` +
            `<head></head><body><div id="root"><p>${text}</p></div>` +
            (forgedFirst ? reportScript(reportFor(ask, "settled")) : "") +
            (report === null ? "" : reportScript(reportFor(ask, report))) +
            `</body></html>`,
        ),
    },
    { weight: 1, arbitrary: planted },
    { weight: 1, arbitrary: fc.anything() },
  );
const pngBytes = fc.uint8Array({ maxLength: 32 }).map((tail) => Uint8Array.from([...PNG, ...tail]));
const screenshot = fc.oneof(
  { weight: 4, arbitrary: pngBytes.map(b64) },
  { weight: 1, arbitrary: pngBytes.map((bytes) => b64(bytes).replace(/(.{4})/g, "$1\n")) },
  { weight: 1, arbitrary: fc.uint8Array({ maxLength: 16 }).map(b64) },
  { weight: 1, arbitrary: planted },
  { weight: 1, arbitrary: fc.constantFrom("", "====", "A", "AAAA=", "\n\n", null, 7) },
  { weight: 1, arbitrary: fc.anything() },
);
/** A deeply nested array, which a recursive reader would overflow on. */
const deep = (() => {
  let value = [MARKER];
  for (let i = 0; i < 100_000; i += 1) value = [value];
  return value;
})();
const answerValue = (ask) =>
  fc.oneof(
    {
      weight: 6,
      arbitrary: fc
        .tuple(
          fc.oneof(
            { weight: 5, arbitrary: fc.constant(true) },
            { weight: 1, arbitrary: fc.anything() },
          ),
          content(ask),
          screenshot,
          fc.boolean(),
        )
        .map(([success, html, picture, withErrors]) => ({
          success,
          result: { content: html, screenshot: picture },
          ...(withErrors && { errors: [{ code: 2001, message: MARKER }] }),
        })),
    },
    {
      weight: 2,
      arbitrary: fc.tuple(fc.anything(), planted).map(([code, message]) => ({
        success: false,
        errors: [{ code, message }],
        messages: [message],
      })),
    },
    { weight: 1, arbitrary: fc.anything() },
    { weight: 1, arbitrary: fc.jsonValue() },
    { weight: 1, arbitrary: planted },
    { weight: 1, arbitrary: fc.constant(deep) },
    { weight: 1, arbitrary: fc.constant(`${MARKER}`.repeat(50_000)) },
  );
const body = (ask) =>
  fc.oneof(
    { weight: 6, arbitrary: answerValue(ask).map((value) => ({ read: "json", value })) },
    {
      weight: 1,
      arbitrary: fc
        .constantFrom("too_large", "unreadable", "not_json")
        .map((reason) => ({ read: "failed", reason })),
    },
  );

const plainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

test("classifySnapshot answers anything with one of five outcomes, leaking nothing", () => {
  // How many answers reached each outcome, so the test fails if the
  // generators stop reaching one.
  const reached = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  fc.assert(
    fc.property(
      status,
      headers,
      expected.chain((ask) => fc.tuple(fc.constant(ask), body(ask))),
      (code, fields, [ask, answer]) => {
        const outcome = classifySnapshot(code, fields, answer, ask);
        assert.ok(KINDS.includes(outcome.kind), outcome.kind);
        reached[outcome.kind] += 1;
        if (outcome.kind === "error") {
          assert.equal(typeof outcome.detail, "string");
          for (const secret of [MARKER, SESSION, TOKEN])
            assert.ok(!outcome.detail.includes(secret), outcome.detail);
        }
        const ran =
          code === 200 &&
          answer.read === "json" &&
          plainObject(answer.value) &&
          answer.value.success === true;
        const { browserMs } = outcome;
        if (browserMs !== null) {
          assert.ok(Number.isSafeInteger(browserMs), String(browserMs));
          assert.ok(ran || outcome.kind === "timeout" ? browserMs > 0 : browserMs >= 0);
        }
        if (outcome.kind === "busy" && outcome.retryAfterMs !== null)
          assert.ok(
            Number.isSafeInteger(outcome.retryAfterMs) &&
              outcome.retryAfterMs >= 0 &&
              outcome.retryAfterMs % 1000 === 0,
          );
        if (outcome.kind === "drawn" || outcome.kind === "failed") {
          const html = answer.value.result.content;
          assert.equal(rootRenderState(html), outcome.report.state);
          assert.equal(outcome.report.page_id, ask.pageId);
          assert.equal(outcome.report.view_id, ask.viewId);
          assert.equal(outcome.report.theme, ask.theme);
        }
        if (outcome.kind === "drawn") {
          assert.equal(rootRenderState(answer.value.result.content), "settled");
          assert.ok(PNG.every((byte, i) => outcome.image[i] === byte));
          assert.ok(outcome.image.length <= RENDER_IMAGE_MAX_BYTES);
          assert.equal(outcome.mediaType, "image/png");
        }
      },
    ),
    runs,
  );
  for (const kind of KINDS) assert.ok(reached[kind] > 0, `no answer was ${kind}`);
});

// --- browserMsFrom ---------------------------------------------------------

/** The whole milliseconds at or above `raw`, a plain decimal, exactly: the
 * number as one integer over a power of ten, divided rounding up. */
function ceiling(raw) {
  const [whole, fraction = ""] = raw.split(".");
  const scaled = BigInt(whole + fraction);
  const scale = 10n ** BigInt(fraction.length);
  return (scaled + scale - 1n) / scale;
}

test("browserMsFrom is null or the whole milliseconds at or above the decimal, within its bound", () => {
  fc.assert(
    fc.property(headerValue, (value) => {
      const fields = headersOf([[BROWSER_RUN.browserMsHeader, value]]);
      const ms = browserMsFrom(fields);
      const raw = fields.get(BROWSER_RUN.browserMsHeader)?.trim() ?? "";
      // The documented shape: up to nine whole places, up to twenty after
      // the point.
      const plain = /^\d{1,9}(\.\d{1,20})?$/.test(raw);
      if (plain && ceiling(raw) <= BigInt(BROWSER_MS_MAX)) assert.notEqual(ms, null, raw);
      if (ms === null) return;
      assert.ok(Number.isSafeInteger(ms) && ms >= 0, String(ms));
      assert.ok(ms <= BROWSER_MS_MAX, String(ms));
      assert.ok(plain, raw);
      assert.equal(BigInt(ms), ceiling(raw), raw);
    }),
    runs,
  );
});

test("classifySnapshot answers a report for another Page, view or theme with an error", () => {
  const ask = { pageId: PAGE, viewId: "v1", theme: "light" };
  const other = fc.oneof(
    fc
      .uuid({ version: 4 })
      .filter((id) => id !== PAGE)
      .map((pageId) => ({ ...ask, pageId })),
    fc.option(fc.constantFrom("v2", "v10"), { nil: null }).map((viewId) => ({ ...ask, viewId })),
    fc.constant({ ...ask, theme: "dark" }),
  );
  fc.assert(
    fc.property(other, fc.constantFrom("settled", "failed"), pngBytes, (reported, state, png) => {
      // The asked report comes first; the reader takes the last.
      const html =
        `<!DOCTYPE html><html lang="en" data-render-state="${state}"><head></head>` +
        `<body><div id="root"></div>${reportScript(reportFor(ask, state))}` +
        `${reportScript(reportFor(reported, state))}</body></html>`;
      const outcome = classifySnapshot(
        200,
        new Headers(),
        { read: "json", value: { success: true, result: { content: html, screenshot: b64(png) } } },
        ask,
      );
      assert.equal(outcome.kind, "error");
    }),
    runs,
  );
});
