/**
 * The renderer client (docs/adr/pages-render-links.md, Decision 6): asks a
 * server browser to open a render page and answers with its picture and its
 * render report.
 *
 * The service is Cloudflare Browser Run's `snapshot` Quick Action, which loads
 * a URL and returns the page's HTML and a screenshot in one call. A
 * deployment on Cloudflare calls it through a `browser` binding named
 * `BROWSER`; any other deployment calls it over HTTPS with
 * `PAGES_RENDER_ACCOUNT_ID` and `PAGES_RENDER_API_TOKEN`. Neither is required:
 * `pageRenderer` answers null when the deployment names no renderer, and
 * render links still work without one.
 *
 * A caller asks for a render with a RenderAsk: the deployment's origin, the
 * Page, an optional saved view, the theme and the render session token.
 * `snapshotRequest` checks the ask and builds the call's body from it: the
 * render page's address and the session cookie. `classifySnapshot` decides
 * what an answer means, and refuses a report for another Page, view or theme
 * than the one asked for. The two transports only carry the body there and
 * the answer back. Every call resolves to a SnapshotOutcome and never
 * rejects. `browserMs` is the browser time the service reports for the call,
 * or null when it reports none or reports a zero that can't be true: on a
 * timeout, or on any outcome of a 200 answer whose `success` is true, since a
 * browser ran for either. The caller settles its
 * budget reservation only on a number, and keeps the whole reservation on
 * null.
 *
 * Nothing that leaves this module carries the API token, the session token or
 * the service's response body: an outcome's `detail` is a fixed phrase with
 * at most the HTTP status and the service's error code.
 */
import { IMAGE_MAX_BYTES } from "../shared/image-assets.ts";
import {
  RENDER_ENDED_SELECTOR,
  renderReportIn,
  rootRenderState,
  type RenderReport,
  type RenderTheme,
} from "../shared/render-report.ts";
import { validViewId } from "../shared/views.ts";
import { readBoundedBytes } from "./http-safety.ts";
import { validPageId } from "./registration.ts";
import { RENDER_COOKIE, renderCookiePath, renderLinksEnabled } from "./render-links.ts";

/**
 * What this module relies on about the `snapshot` Quick Action, from
 * Cloudflare's Browser Run docs as read on 2026-12-06. A correction to the
 * service's contract belongs here; the body's field names are in
 * `snapshotRequest` below.
 *
 * - The binding is called as `quickAction("snapshot", body)`. The docs'
 *   examples return its result from a fetch handler, so it is taken to be a
 *   Response; anything else is an error. Live: it is a Response.
 * - The body's schema is strict. Live: an unknown key answers 400
 *   `unrecognized_keys`, so the body can carry no field of this module's own.
 * - Over HTTPS the call is a POST to `endpoint` with a bearer token and a
 *   JSON body. `cacheTTL` defaults to five seconds; `endpoint` sets 0, which
 *   turns the service's response cache off.
 * - The binding caches too. Live: a repeat of one body answered in
 *   milliseconds with the first call's picture and the first call's browser
 *   time. The binding takes no `cacheTTL`, so each call's address carries a
 *   fresh `r` value (`snapshotRequest`), which the render page ignores. A
 *   cached answer would be an old picture and its time counted twice.
 * - Success is HTTP 200 with `{ success: true, result: { screenshot, content
 *   } }`: the screenshot base64-encoded, the content the page's HTML. Live:
 *   as documented.
 * - Every Quick Action response is documented to carry `X-Browser-Ms-Used`,
 *   the browser milliseconds the call used. Live: the binding's answers
 *   carry it, as a decimal such as `267.263671875`, and a call whose wait ran
 *   out carries `0`.
 * - A 429 means the account is at its limit; it carries `Retry-After` and
 *   `{ success: false, errors: [{ code: 2001 }] }`. Not seen live.
 * - A 422 is read as a timeout. Live: a wait that runs out answers 422 with
 *   error code 6002, after about twice the wait (17 seconds for an 8 second
 *   wait, 52 for 25).
 *
 * "Live" is what twelve calls through a `browser` binding answered on
 * 2026-12-07, against a public page. A render page, the cookie's arrival and
 * a 429 are not checked.
 */
export const BROWSER_RUN = {
  action: "snapshot",
  endpoint: (accountId: string) =>
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/browser-run/snapshot?cacheTTL=0`,
  /** An account id is 32 lowercase hex digits; it goes into the URL path. */
  accountId: /^[0-9a-f]{32}$/,
  browserMsHeader: "x-browser-ms-used",
  busyStatus: 429,
  timeoutStatus: 422,
} as const;

/** The browser's viewport: a desktop width, and tall enough that most of a
 * Page's first screens are in one picture. Scale 1 keeps the PNG small; a
 * picture that needs more detail asks for one view instead. */
export const RENDER_VIEWPORT = Object.freeze({ width: 1280, height: 1600, deviceScaleFactor: 1 });
/** The service's limit on loading the render page's document. The page is
 * the build's static shell, so five seconds is generous. */
export const RENDER_NAVIGATION_MS = 5_000;
/** The service's limit on waiting for the page to end. With the navigation
 * limit it makes the 30 seconds the budget reserves for a call (Decision 7).
 * The render page settles at most 20 seconds after it draws
 * (render-machine.ts RENDER_DEADLINE_MS). A Page with a widget that never
 * draws answers with a picture inside this wait only when the page loads and
 * draws within about five seconds; a slower one runs out the wait. */
export const RENDER_WAIT_MS = 25_000;
/** When this client stops waiting for the service, and answers `timeout`
 * itself. A render that ends inside the service's limits answers before
 * this. A wait that runs out does not: the service answers it after about
 * twice the wait (BROWSER_RUN's notes), past this and close to the tool
 * deadline of 60 seconds (tool-deadline.ts), so the client never waits for
 * that answer. */
export const RENDER_ABANDON_MS = 35_000;
/** The largest picture taken: the limit on any image asset. */
export const RENDER_IMAGE_MAX_BYTES = IMAGE_MAX_BYTES;
/**
 * What the service waits for: the render page's end state, settled or
 * failed, which only the render page's code sets (RENDER_ENDED_SELECTOR). A
 * page that fails answers at once instead of running out the wait.
 */
export const RENDER_WAIT_SELECTOR = RENDER_ENDED_SELECTOR;

/** The most of a successful answer read. A 5 MiB picture is 6.67 MiB of
 * base64; the rest is the page's HTML. A larger answer is an error. A
 * picture of the fixed viewport is usually far under its 5 MiB limit, so most
 * of the bound is the page's HTML, and a Page whose HTML alone passes about
 * 5 MiB with a full-size picture is refused as too large. */
export const ANSWER_MAX_BYTES = 12 * 1024 * 1024;
/** The most of a refusal read: enough for the service's error code. */
const REFUSAL_MAX_BYTES = 64 * 1024;
/** The most browser time believed from the header. The service holds a call
 * to a minute; anything over ten is a broken header, not a measurement. */
const BROWSER_MS_MAX = 10 * 60 * 1000;
/** The longest `Retry-After` believed, in seconds: a day. */
const RETRY_AFTER_MAX_S = 24 * 60 * 60;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A render session token: a capability as operation-journal.ts
 * `signCapability` writes it, `<prefix>.<payload>.<signature>` in base64url,
 * no longer than a render route reads (render-links.ts). */
const SESSION_TOKEN = /^[A-Za-z0-9._-]{1,4096}$/;

/** What a call's `r` value can be: 1 to 64 ASCII letters, digits and
 * hyphens, which covers a UUID. */
const CALL_ID = /^[A-Za-z0-9-]{1,64}$/;

/** One render a caller asks for. */
export type RenderAsk = {
  /** The deployment's public origin: `https://host` or `https://host:port`. */
  origin: string;
  pageId: string;
  /** One saved view, or null for the whole Page. */
  viewId: string | null;
  theme: RenderTheme;
  /** The render session token: the cookie's value. */
  session: string;
};
export type SnapshotRequest = {
  url: string;
  formats: ["content", "screenshot"];
  viewport: { width: number; height: number; deviceScaleFactor: number };
  cookies: {
    name: string;
    value: string;
    domain: string;
    path: string;
    secure: true;
    httpOnly: true;
    sameSite: "Strict" | "Lax" | "None";
  }[];
  gotoOptions: { waitUntil: "domcontentloaded"; timeout: number };
  waitForSelector: { selector: string; timeout: number };
  screenshotOptions: { type: "png"; fullPage: false };
};

/**
 * The `snapshot` body for `ask`: the render page's address, with the theme
 * always in it so a render never follows the browser's colour preference,
 * and the session in a cookie on that Page's render routes. Throws a
 * TypeError that names no value unless the origin is a bare https origin
 * whose host a cookie can name, the Page and view ids have their shapes, the theme is light or dark, and
 * the session can be a render session token.
 *
 * `callId`, when given, goes in the address as `r`. A different value makes
 * a different body, which the service's response cache cannot answer from
 * an earlier call. The render page reads `theme` and `view` only.
 */
export function snapshotRequest(ask: RenderAsk, callId?: string): SnapshotRequest {
  const { origin, pageId, viewId, theme, session } = ask;
  let host: URL;
  try {
    host = new URL(origin);
  } catch {
    throw new TypeError("The render origin is not a URL");
  }
  if (host.protocol !== "https:" || host.origin !== origin)
    throw new TypeError("The render origin must be a bare https origin");
  // The cookie's domain is the hostname, so it must be a host a cookie can
  // name: not an IPv6 literal, and no leading or trailing dot or empty label.
  const { hostname } = host;
  if (
    hostname.startsWith("[") ||
    hostname.startsWith(".") ||
    hostname.endsWith(".") ||
    hostname.includes("..")
  )
    throw new TypeError("The render origin's host can't carry a cookie");
  if (!validPageId(pageId)) throw new TypeError("The render Page id is malformed");
  if (viewId !== null && !validViewId(viewId))
    throw new TypeError("The render view id is malformed");
  if (theme !== "light" && theme !== "dark") throw new TypeError("The render theme is unknown");
  if (typeof session !== "string" || !SESSION_TOKEN.test(session))
    throw new TypeError("The render session is malformed");
  if (callId !== undefined && (typeof callId !== "string" || !CALL_ID.test(callId)))
    throw new TypeError("The render call id is malformed");
  const view = viewId === null ? "" : `&view=${encodeURIComponent(viewId)}`;
  const call = callId === undefined ? "" : `&r=${callId}`;
  return {
    url: `${origin}/render/${pageId}?theme=${theme}${view}${call}`,
    formats: ["content", "screenshot"],
    viewport: { ...RENDER_VIEWPORT },
    cookies: [
      {
        // The service's cookie takes a domain or a url, so this one is
        // domain-matching, unlike the host-only cookie renderSessionCookie
        // sets; its path, /render/<page_id>/, is what scopes it.
        name: RENDER_COOKIE,
        value: session,
        domain: hostname,
        path: renderCookiePath(pageId),
        secure: true,
        httpOnly: true,
        sameSite: "Strict",
      },
    ],
    gotoOptions: { waitUntil: "domcontentloaded", timeout: RENDER_NAVIGATION_MS },
    waitForSelector: { selector: RENDER_WAIT_SELECTOR, timeout: RENDER_WAIT_MS },
    screenshotOptions: { type: "png", fullPage: false },
  };
}

export type SnapshotOutcome =
  /** The page settled and the picture is a PNG within the image limit. */
  | {
      kind: "drawn";
      image: Uint8Array;
      mediaType: "image/png";
      report: RenderReport;
      browserMs: number | null;
    }
  /** The page reported itself failed. No picture is returned. */
  | { kind: "failed"; report: RenderReport; browserMs: number | null }
  /** The service ran out of time, or this client stopped waiting. */
  | { kind: "timeout"; browserMs: number | null }
  /** The service is at its limit; `retryAfterMs` when it said when. */
  | { kind: "busy"; retryAfterMs: number | null; browserMs: number | null }
  | { kind: "error"; status: number | null; detail: string; browserMs: number | null };

/** What was read of an answer's body. */
export type SnapshotBody =
  | { read: "json"; value: unknown }
  | { read: "failed"; reason: "too_large" | "unreadable" | "not_json" };

/** The report a render must carry: the ask's Page, view and theme. */
export type ExpectedReport = Pick<RenderAsk, "pageId" | "viewId" | "theme">;

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** The header's browser milliseconds, rounded up to a whole one, or null
 * unless it is a plain decimal number no larger than BROWSER_MS_MAX. The
 * service sends a fraction (`267.263671875`); a budget counts whole
 * milliseconds and never rounds a cost down. The rounding reads the digits,
 * so a fraction finer than a double holds (`1.0000000000000001`) still
 * rounds up. */
export function browserMsFrom(headers: Headers): number | null {
  const raw = headers.get(BROWSER_RUN.browserMsHeader)?.trim() ?? "";
  const decimal = /^(\d{1,9})(?:\.(\d{1,20}))?$/.exec(raw);
  if (!decimal) return null;
  const ms = Number(decimal[1]) + (/[1-9]/.test(decimal[2] ?? "") ? 1 : 0);
  return ms <= BROWSER_MS_MAX ? ms : null;
}

/** `Retry-After` in milliseconds when it is a number of seconds; an HTTP
 * date or anything else is null. */
function retryAfterMs(headers: Headers): number | null {
  const raw = headers.get("retry-after")?.trim() ?? "";
  if (!/^\d{1,9}$/.test(raw)) return null;
  const seconds = Number(raw);
  return seconds <= RETRY_AFTER_MAX_S ? seconds * 1000 : null;
}

/** The service's first error code, when it is a small whole number. */
function serviceCode(body: SnapshotBody): number | null {
  if (body.read !== "json" || !plainObject(body.value)) return null;
  const errors = body.value.errors;
  const code = Array.isArray(errors) && plainObject(errors[0]) ? errors[0].code : null;
  return Number.isSafeInteger(code) && (code as number) >= 0 && (code as number) < 1e6
    ? (code as number)
    : null;
}

const failure = (
  phrase: string,
  status: number | null,
  browserMs: number | null,
  code: number | null = null,
): SnapshotOutcome => ({
  kind: "error",
  status,
  detail:
    status === null
      ? phrase
      : `${phrase} (status ${status}${code === null ? "" : `, code ${code}`})`,
  browserMs,
});

/** The decoded picture, or why it isn't one. Base64 is often wrapped in
 * lines, so ASCII whitespace is removed first; the compact string's size is
 * checked before it is decoded. */
function pictureOf(screenshot: unknown): Uint8Array | "missing" | "not_base64" | "too_large" {
  if (typeof screenshot !== "string") return "missing";
  const compact = screenshot.replace(/[\t\n\f\r ]/g, "");
  if (!compact) return "missing";
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return "not_base64";
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  if ((compact.length / 4) * 3 - padding > RENDER_IMAGE_MAX_BYTES) return "too_large";
  const binary = atob(compact);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const isPng = (bytes: Uint8Array) =>
  bytes.length > PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, i) => bytes[i] === byte);

/**
 * What the service's answer means: `status` and `headers` as received, `body`
 * as read, and `expected` the ask's Page, view and theme. Pure, so every case
 * is tested without a transport.
 *
 * A report for another Page, view or theme is an error, settled or failed. A
 * failed page is `failed` whatever its picture holds, since no picture of a
 * failed page is returned. A page whose HTML holds no render report is an
 * error: the picture can't be trusted to show the render page. So is a report
 * whose `state` is not the root's `data-render-state`: the report is then
 * not the page's own, or the page ended without writing it.
 *
 * A 200 answer whose `success` is true means a browser ran, so every outcome
 * from one, an error included, never carries a zero: it carries null, as a
 * timeout does, and the caller keeps its whole reservation. A zero stays on
 * `busy`, on another status, and on a 200 whose body is unread or reports a
 * failure.
 */
export function classifySnapshot(
  status: number,
  headers: Headers,
  body: SnapshotBody,
  expected: ExpectedReport,
): SnapshotOutcome {
  const browserMs = browserMsFrom(headers);
  if (status === BROWSER_RUN.busyStatus)
    return { kind: "busy", retryAfterMs: retryAfterMs(headers), browserMs };
  // A wait that ran out reports no browser time (`0`), though the browser
  // ran for the whole wait. A zero is not believed here, so the caller keeps
  // its full reservation for the call.
  if (status === BROWSER_RUN.timeoutStatus)
    return { kind: "timeout", browserMs: browserMs || null };
  if (status !== 200) return failure("The renderer refused", status, browserMs, serviceCode(body));
  if (body.read === "failed")
    return failure(
      body.reason === "too_large"
        ? "The renderer's answer is too large"
        : body.reason === "not_json"
          ? "The renderer's answer is not JSON"
          : "The renderer's answer could not be read",
      status,
      browserMs,
    );
  const answer = body.value;
  if (!plainObject(answer) || answer.success !== true)
    return failure("The renderer reported a failure", status, browserMs, serviceCode(body));
  const ranMs = browserMs || null;
  const result = plainObject(answer.result) ? answer.result : null;
  if (!result || typeof result.content !== "string")
    return failure("The renderer's answer holds no page", status, ranMs);
  const report = renderReportIn(result.content);
  if (!report) return failure("The rendered page holds no render report", status, ranMs);
  if (rootRenderState(result.content) !== report.state)
    return failure("The rendered page's end state is not its report's", status, ranMs);
  if (
    report.page_id !== expected.pageId ||
    report.view_id !== expected.viewId ||
    report.theme !== expected.theme
  )
    return failure("The rendered page reports another Page, view or theme", status, ranMs);
  if (report.state === "failed") return { kind: "failed", report, browserMs: ranMs };
  const image = pictureOf(result.screenshot);
  if (image === "missing") return failure("The renderer's answer holds no picture", status, ranMs);
  if (image === "not_base64") return failure("The renderer's picture is not base64", status, ranMs);
  if (image === "too_large")
    return failure("The renderer's picture is over the image limit", status, ranMs);
  if (!isPng(image)) return failure("The renderer's picture is not a PNG", status, ranMs);
  return { kind: "drawn", image, mediaType: "image/png", report, browserMs: ranMs };
}

/** Read `response`'s body within its bound: a successful answer's or a
 * refusal's. A cancel is not awaited (http-safety.ts readBoundedBytes): an
 * upstream body whose cancel stalls must not hold the call. */
async function bodyOf(response: Response, signal: AbortSignal): Promise<SnapshotBody> {
  const limit = response.status === 200 ? ANSWER_MAX_BYTES : REFUSAL_MAX_BYTES;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    response.body?.cancel().catch(() => {});
    return { read: "failed", reason: "too_large" };
  }
  let text: string;
  try {
    text = new TextDecoder().decode(
      await readBoundedBytes(response.body, limit, { signal, awaitCancel: false }),
    );
  } catch (error) {
    return {
      read: "failed",
      reason:
        error instanceof Error && error.name === "BodyTooLargeError" ? "too_large" : "unreadable",
    };
  }
  try {
    return { read: "json", value: JSON.parse(text) };
  } catch {
    return { read: "failed", reason: "not_json" };
  }
}

/**
 * Run `call` until it answers, RENDER_ABANDON_MS pass, or `signal` aborts.
 * The last two resolve a fresh `timeout` and abort the signal handed to
 * `call`; a call that can't be aborted is left to finish unread. A `call`
 * that rejects or throws resolves an error. Exported for tests.
 */
export function within(
  signal: AbortSignal | undefined,
  call: (signal: AbortSignal) => Promise<SnapshotOutcome>,
): Promise<SnapshotOutcome> {
  const timedOut: SnapshotOutcome = { kind: "timeout", browserMs: null };
  if (signal?.aborted) return Promise.resolve(timedOut);
  const controller = new AbortController();
  return new Promise((resolve) => {
    let ended = false;
    const end = (outcome: SnapshotOutcome) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abandon);
      resolve(outcome);
    };
    const abandon = () => {
      end(timedOut);
      controller.abort();
    };
    const timer = setTimeout(abandon, RENDER_ABANDON_MS);
    signal?.addEventListener("abort", abandon, { once: true });
    const failed = () => end(failure("The renderer call failed", null, null));
    let running: Promise<SnapshotOutcome>;
    try {
      running = call(controller.signal);
    } catch {
      failed();
      return;
    }
    running.then(end, failed);
  });
}

export type BrowserBinding = {
  quickAction(action: string, body: unknown): Promise<unknown>;
};
export type RendererEnv = {
  PAGES_RENDER_LINKS?: unknown;
  PAGES_RENDER_ACCOUNT_ID?: unknown;
  PAGES_RENDER_API_TOKEN?: unknown;
  BROWSER?: unknown;
};
export type PageRenderer = {
  /** Which way the service is reached. */
  transport: "binding" | "https";
  snapshot(ask: RenderAsk & { signal?: AbortSignal }): Promise<SnapshotOutcome>;
};

const bindingOf = (value: unknown): BrowserBinding | null =>
  !!value &&
  typeof value === "object" &&
  typeof (value as { quickAction?: unknown }).quickAction === "function"
    ? (value as BrowserBinding)
    : null;

/** A transport whose service answered something other than a Response. */
const NOT_A_RESPONSE = () =>
  failure("The renderer answered something other than a response", null, null);

const presentString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * One snapshot of `ask` over `transport`, which takes the body, as an object
 * and as JSON, and returns the service's answer. An ask `snapshotRequest` refuses is the caller's
 * mistake; the renderer still answers rather than throws, and calls no
 * service.
 */
function snapshotWith(
  ask: RenderAsk & { signal?: AbortSignal },
  callId: () => string,
  transport: (
    request: SnapshotRequest,
    body: string,
    signal: AbortSignal,
  ) => Promise<Response | SnapshotOutcome>,
): Promise<SnapshotOutcome> {
  let request: SnapshotRequest;
  let body: string;
  try {
    request = snapshotRequest(ask, callId());
    body = JSON.stringify(request);
  } catch {
    return Promise.resolve(failure("The render request was refused", null, null));
  }
  const expected: ExpectedReport = { pageId: ask.pageId, viewId: ask.viewId, theme: ask.theme };
  return within(ask.signal, async (signal) => {
    const answer = await transport(request, body, signal);
    if (!(answer instanceof Response)) return answer;
    return classifySnapshot(answer.status, answer.headers, await bodyOf(answer, signal), expected);
  });
}

/**
 * The deployment's renderer, or null when render links are off or it names
 * none. A `BROWSER` binding with `quickAction` wins; otherwise both
 * `PAGES_RENDER_ACCOUNT_ID` and `PAGES_RENDER_API_TOKEN` must be set, and the
 * account id must look like one. `send` stands in for `fetch` in tests, and
 * `callId` for the random value each call's address carries.
 */
export function pageRenderer(
  env: RendererEnv,
  {
    send = fetch,
    callId = () => crypto.randomUUID(),
  }: { send?: typeof fetch; callId?: () => string } = {},
): PageRenderer | null {
  if (!renderLinksEnabled(env)) return null;
  const binding = bindingOf(env.BROWSER);
  if (binding)
    return {
      transport: "binding",
      snapshot: (ask) =>
        snapshotWith(ask, callId, async (request) => {
          let answer: unknown;
          try {
            answer = await binding.quickAction(BROWSER_RUN.action, request);
          } catch {
            return failure("The renderer call failed", null, null);
          }
          return answer instanceof Response ? answer : NOT_A_RESPONSE();
        }),
    };
  const accountId = presentString(env.PAGES_RENDER_ACCOUNT_ID);
  const token = presentString(env.PAGES_RENDER_API_TOKEN);
  if (!accountId || !token || !BROWSER_RUN.accountId.test(accountId)) return null;
  const endpoint = BROWSER_RUN.endpoint(accountId);
  return {
    transport: "https",
    snapshot: (ask) =>
      snapshotWith(ask, callId, async (_request, body, signal) => {
        let response: unknown;
        try {
          response = await send(endpoint, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body,
            // The bearer token never follows a redirect.
            redirect: "error",
            signal,
          });
        } catch {
          return failure("The renderer is unreachable", null, null);
        }
        return response instanceof Response ? response : NOT_A_RESPONSE();
      }),
  };
}
