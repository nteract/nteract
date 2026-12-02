// @ts-check
// Include authentication and the response body in one deadline. The server's
// authentication lookup can take 10 seconds; a normal rollout takes longer.
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * @typedef {Error & {
 *   code?: unknown;
 *   status?: number;
 *   httpStatus?: number;
 *   retryable?: boolean;
 *   retryAfterMs?: number;
 * }} RequestError
 * @typedef {{ get?: (name: string) => string | null | undefined }} HeaderReader
 * @typedef {{
 *   timeoutMs?: number;
 *   fetch?: typeof globalThis.fetch;
 *   setTimeout?: typeof globalThis.setTimeout;
 *   clearTimeout?: typeof globalThis.clearTimeout;
 * }} RequestRuntimeOptions
 */

/** @type {Set<(headers: Headers) => void>} */
const responseObservers = new Set();
/** Observe the headers of every response this module receives, before its
 * body is read. An observer's exception never reaches the request.
 * @param {(headers: Headers) => void} fn
 * @returns {() => boolean} */
export function observeResponses(fn) {
  responseObservers.add(fn);
  return () => responseObservers.delete(fn);
}

// A gateway answers with these while the origin restarts or is unreachable,
// for example Cloudflare's HTML error pages during a deploy.
const GATEWAY_STATUSES = new Set([502, 503, 504]);
// The messages fetch rejects with for a transport failure: Chromium, Firefox,
// Safari and Node. Anchored so "Failed to fetch dynamically imported module"
// (a retired chunk, which needs a reload) stays out.
const FETCH_FAILURE =
  /^(?:Failed to fetch|NetworkError when attempting to fetch resource\.|Load failed|fetch failed)$/;

/**
 * Whether a request failed in a way the server fixes by itself, such as a
 * restart: a 502, 503 or 504 (JSON or a proxy's HTML), a JSON error marked
 * `retryable`, or a transport failure. The person can't act on one, so the
 * viewer shows Offline and retries instead of a banner. A 4xx, a 500 and a
 * timeout are not transient.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isTransientFailure(error) {
  if (error === null || typeof error !== "object") return false;
  const record = /** @type {Record<string, unknown>} */ (error);
  if (record.retryable === true || record.code === "NETWORK_ERROR") return true;
  if (
    (typeof record.status === "number" && GATEWAY_STATUSES.has(record.status)) ||
    (typeof record.httpStatus === "number" && GATEWAY_STATUSES.has(record.httpStatus))
  )
    return true;
  return error instanceof TypeError && FETCH_FAILURE.test(error.message);
}

/**
 * Whether a request went unanswered: a transient failure (isTransientFailure)
 * or this module's own deadline (REQUEST_TIMEOUT). Neither says anything
 * about the session or the Page, so a check that runs on its own schedule
 * asks again instead of reporting it. A caller's own abort is not one.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isUnansweredFailure(error) {
  const code =
    error !== null && typeof error === "object"
      ? /** @type {Record<string, unknown>} */ (error).code
      : undefined;
  return isTransientFailure(error) || code === "REQUEST_TIMEOUT";
}

/**
 * How long a failed response asks the caller to wait, in ms, or undefined:
 * the body's `retry_after_ms` when it is a positive integer, else the
 * Retry-After header as whole seconds or an HTTP date still in the future.
 * `now` is the wall clock in ms, for an HTTP date.
 * @param {HeaderReader | null | undefined} headers
 * @param {unknown} [body]
 * @param {number} [now]
 * @returns {number | undefined}
 */
export function retryAfterOf(headers, body, now = Date.now()) {
  const fromBody =
    body && typeof body === "object"
      ? /** @type {Record<string, unknown>} */ (body).retry_after_ms
      : undefined;
  if (typeof fromBody === "number" && Number.isSafeInteger(fromBody) && fromBody > 0)
    return fromBody;
  const header = headers?.get?.("retry-after")?.trim();
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    const ms = Number(header) * 1000;
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  }
  const at = Date.parse(header);
  return Number.isFinite(at) && at > now ? Math.ceil(at - now) : undefined;
}

/**
 * @param {Response} response
 * @returns {RequestError}
 */
function invalidResponse(response) {
  const retryAfterMs = retryAfterOf(response.headers);
  return Object.assign(Error(`The server returned an unexpected response (${response.status})`), {
    code: "INVALID_RESPONSE",
    httpStatus: response.status,
    // A proxy's HTML 404 is not evidence that a Page was deleted. Only the
    // application's structured JSON errors can change authentication/access.
    ...(response.status >= 500 ? { status: response.status } : {}),
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  });
}

/**
 * @param {string | URL | Request} url
 * @param {RequestInit} [options]
 * @param {RequestRuntimeOptions} [runtime]
 * @returns {Promise<any>}
 */
export async function request(
  url,
  options = {},
  {
    timeoutMs = REQUEST_TIMEOUT_MS,
    fetch: fetchRequest = globalThis.fetch,
    setTimeout: schedule = globalThis.setTimeout,
    clearTimeout: cancel = globalThis.clearTimeout,
  } = {},
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new TypeError("A request needs a positive, finite timeout");
  const callerSignal = options.signal;
  callerSignal?.throwIfAborted();
  const controller = new AbortController();
  /** @type {(reason?: unknown) => void} */
  let rejectInterrupted;
  const interrupted = new Promise((_, reject) => {
    rejectInterrupted = reject;
  });
  /** @param {unknown} reason */
  const interrupt = (reason) => {
    controller.abort(reason);
    rejectInterrupted(reason);
  };
  const onAbort = () => interrupt(callerSignal?.reason);
  callerSignal?.addEventListener("abort", onAbort, { once: true });
  const timer = schedule(
    () =>
      interrupt(
        Object.assign(Error("The request timed out. Please try again."), {
          name: "TimeoutError",
          code: "REQUEST_TIMEOUT",
        }),
      ),
    timeoutMs,
  );

  try {
    // The explicit race also settles when a transport or body reader ignores
    // AbortSignal. Checks after each await prevent late responses being used.
    const work = (async () => {
      controller.signal.throwIfAborted();
      /** @type {Response} */
      let response;
      try {
        response = await fetchRequest(url, { ...options, signal: controller.signal });
      } catch (error) {
        controller.signal.throwIfAborted();
        // Fetch uses TypeError for transport failures. Mark only this boundary,
        // so callers need not retry arbitrary TypeErrors from their own code.
        if (error instanceof TypeError) /** @type {RequestError} */ (error).code = "NETWORK_ERROR";
        throw error;
      }
      controller.signal.throwIfAborted();
      for (const observe of responseObservers) {
        try {
          observe(response.headers);
        } catch {}
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!/^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(contentType)) {
        void response.body?.cancel().catch(() => {});
        throw invalidResponse(response);
      }
      /** @type {unknown} */
      let body;
      try {
        body = await response.json();
      } catch {
        controller.signal.throwIfAborted();
        throw invalidResponse(response);
      }
      controller.signal.throwIfAborted();
      if (!response.ok) {
        const record =
          body && !Array.isArray(body) && typeof body === "object"
            ? /** @type {Record<string, unknown>} */ (body)
            : undefined;
        const message = record
          ? typeof record.error === "string"
            ? record.error
            : record.error && typeof record.error === "object"
              ? /** @type {Record<string, unknown>} */ (record.error).message
              : undefined
          : undefined;
        if (typeof message !== "string") throw invalidResponse(response);
        const retryAfterMs = retryAfterOf(response.headers, body);
        throw Object.assign(Error(message), {
          status: response.status,
          code: record?.code,
          ...(record?.retryable === true && { retryable: true }),
          ...(retryAfterMs !== undefined && { retryAfterMs }),
        });
      }
      return body;
    })();
    return await Promise.race([work, interrupted]);
  } finally {
    cancel(timer);
    callerSignal?.removeEventListener("abort", onAbort);
  }
}

/** @type {Set<(error: unknown) => void>} */
const signedOutObservers = new Set();
/** Observe every tool call the server refused as signed out: a structured
 * JSON 401. A proxy's HTML 401 is not evidence (see invalidResponse). The
 * shell forgets what it remembers for the account and asks for the session
 * again. An observer's exception never reaches the call.
 * @param {(error: unknown) => void} fn
 * @returns {() => boolean} */
export function observeSignedOut(fn) {
  signedOutObservers.add(fn);
  return () => signedOutObservers.delete(fn);
}

/** Tell the signed-out observers about a structured 401, unless its caller
 * had already cancelled the request.
 * @param {unknown} error
 * @param {AbortSignal | null | undefined} signal */
function reportSignedOut(error, signal) {
  const status =
    error !== null && typeof error === "object"
      ? /** @type {Record<string, unknown>} */ (error).status
      : undefined;
  if (status !== 401 || signal?.aborted) return;
  for (const observe of signedOutObservers) {
    try {
      observe(error);
    } catch {}
  }
}

/** Call one Pages tool through /api/tools. Once `signal` aborts, the call
 * rejects with its reason and its answer is never read; a call its caller
 * cancelled never counts as signed out, whatever the server answered.
 * @param {string} operation
 * @param {Record<string, unknown>} [args]
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<any>} */
export async function tool(operation, args = {}, { signal } = {}) {
  try {
    return await request("/api/tools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation, arguments: args }),
      ...(signal && { signal }),
    });
  } catch (error) {
    reportSignedOut(error, signal);
    throw error;
  }
}

/** How long a JSON read (getJson) waits: a preview nobody waits on for long. */
export const READ_TIMEOUT_MS = 10_000;

/** GET one of this origin's JSON routes with this tab's session, as `tool`
 * calls do: a structured 401 counts as signed out. The link-preview routes
 * answer `private, no-store`, so nothing is kept in the browser's cache.
 * @param {string} path
 * @param {{ signal?: AbortSignal; timeoutMs?: number }} [options]
 * @returns {Promise<any>} */
export async function getJson(path, { signal, timeoutMs = READ_TIMEOUT_MS } = {}) {
  try {
    return await request(
      path,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        ...(signal && { signal }),
      },
      { timeoutMs },
    );
  } catch (error) {
    reportSignedOut(error, signal);
    throw error;
  }
}
