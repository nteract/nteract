// @ts-check
/**
 * celld's per-cell request limit, made legible.
 *
 * celld 0.6.3 admits at most `CELLD_MAX_CELL_REQUESTS` (default 64) requests
 * to one Durable Object at a time. A request counts from admission until its
 * context is quiet: the response has been sent, every `waitUntil` promise has
 * settled, and every timer it (or a callback of one of its timers) created
 * has fired or been cleared. At the limit celld answers the stub fetch itself,
 * before the Worker runs, with a plain-text `503 cell request limit reached`
 * and logs `cell_overload_refused` with `in_flight` and `limit`. The caller's
 * code never sees the request, so nothing inside the Page can shape that
 * answer; the gateway that forwarded the request can.
 *
 * `legibleHostRefusal` turns that body into the JSON refusal shape every other
 * Pages error uses, with a stable code and a retry hint. A refused request did
 * no work, so a retry with the same nonce and arguments is safe.
 *
 * Cloudflare reports the same conditions differently: the stub fetch throws.
 * An overloaded object throws an Error with `overloaded: true`, and a
 * transient failure (a lost connection, a reset or code update) throws one
 * with `retryable: true`
 * (developers.cloudflare.com/durable-objects/best-practices/error-handling/).
 * `legibleHostError` answers those two with JSON refusals too, so a thrown
 * overload is `page_busy` rather than the gateway's generic 500. Every other
 * thrown error is rethrown unchanged.
 */

/**
 * @typedef {boolean | "lease" | undefined} RepeatSafety
 */

export const HOST_BUSY_TEXT = "cell request limit reached";

/** What a refusal names, by the namespace the gateway called. */
/** @type {Readonly<Record<string, string>>} */
const SUBJECTS = Object.freeze({
  PAGES: "This Page",
  CATALOGS: "Your account's Catalog",
  PROJECTS: "This Project",
});
/**
 * @param {string | undefined} binding
 * @returns {string}
 */
const subjectOf = (binding) => (binding && SUBJECTS[binding]) || "This Pages object";

/**
 * @param {string} subject
 * @returns {string}
 */
const busyMessage = (subject) =>
  `${subject} is answering as many requests as it can right now; it did not run this one. Retry after retry_after_ms with the same nonce and arguments, and back off exponentially if it repeats.`;

export const PAGE_BUSY = Object.freeze({
  code: /** @type {const} */ ("page_busy"),
  status: 503,
  // celld's refusal: its in-flight count drops as soon as requests finish.
  retryAfterMs: 1000,
  message: busyMessage(SUBJECTS.PAGES),
});

/**
 * How long an overloaded object asks callers to wait, in whole seconds so
 * `retry_after_ms` and `Retry-After` agree: 2 to 5 s, at random. Cloudflare
 * says overloaded calls should not be retried, because a retry adds to the
 * overload. A caller that does retry waits longer than after celld's refusal,
 * and the jitter spreads callers that were refused together.
 * @param {() => number} [random]
 * @returns {number}
 */
export function overloadRetryAfterMs(random = Math.random) {
  return (2 + Math.min(3, Math.floor(random() * 4))) * 1000;
}

/**
 * How a request may be repeated after a lost answer, as `withinToolDeadline`
 * and `safeToRepeat` say it: `true` (a read, or a write whose receipt
 * replays), `false` (a write without a valid nonce) or `"lease"` (a progress
 * creation). `undefined` is a request outside the tool API.
 * @param {string} subject
 * @param {RepeatSafety} [safe]
 * @returns {string}
 */
const transientMessage = (subject, safe) => {
  const failed = `${subject} failed before it answered, for example while it restarted.`;
  if (safe === true)
    return `${failed} It may have started this request: retry it with the same nonce and arguments, and its receipt replays.`;
  if (safe === false)
    return `${failed} This write may have completed. Read back and reconcile before retrying.`;
  if (safe === "lease")
    return `${failed} The document was not edited. If you have its progress_id and lease_token, retry that session; do not loop creating sessions.`;
  return `${failed} Retry a write with the same nonce and arguments, and its receipt replays; read back and reconcile before retrying anything else.`;
};

/** A transient failure between the gateway and an object. Unlike an
 * overload, the object may have started the request, so only a retry that
 * replays its receipt is blind. */
export const PAGE_TRANSIENT_FAILURE = Object.freeze({
  code: /** @type {const} */ ("page_transient_failure"),
  status: 503,
  retryAfterMs: 1000,
  message: transientMessage(SUBJECTS.PAGES),
});

/** Every code the gateway answers a saturated or failed object with. */
export const HOST_REFUSAL_CODES = Object.freeze([PAGE_BUSY.code, PAGE_TRANSIENT_FAILURE.code]);

/**
 * Only a short plain-text 503 can be celld's refusal; a JSON body is ours.
 * @param {Response} response
 * @returns {boolean}
 */
function mayBeHostRefusal(response) {
  if (response.status !== PAGE_BUSY.status || response.body === null) return false;
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  if (type.includes("json")) return false;
  const length = response.headers.get("content-length");
  return length === null || Number(length) <= 128;
}

/**
 * @param {{ code: string; status: number; message: string; retryable?: boolean }} spec
 * @param {number} retryAfterMs
 * @returns {Response}
 */
function refusalResponse({ code, status, message, retryable = true }, retryAfterMs) {
  return new Response(
    JSON.stringify({
      error: message,
      code,
      retryable,
      retry_after_ms: retryAfterMs,
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
        "cache-control": "no-store",
      },
    },
  );
}

/**
 * The JSON refusal for a Page, Catalog or Project at its request limit.
 * @param {{ retryAfterMs?: number; binding?: string }} [options]
 * @returns {Response}
 */
export function pageBusyResponse({ retryAfterMs = PAGE_BUSY.retryAfterMs, binding } = {}) {
  return refusalResponse({ ...PAGE_BUSY, message: busyMessage(subjectOf(binding)) }, retryAfterMs);
}

// The transient refusals this module made, by the binding they name, so the
// tool API can restate one for the request's repeat safety.
/** @type {WeakMap<Response, string | undefined>} */
const transientRefusals = new WeakMap();

/**
 * The JSON refusal for a transient failure between the gateway and an
 * object. Only a request that is safe to repeat (or one outside the tool
 * API) is `retryable`.
 * @param {{ retryAfterMs?: number; binding?: string; safe?: RepeatSafety }} [options]
 * @returns {Response}
 */
export function pageTransientFailureResponse({
  retryAfterMs = PAGE_TRANSIENT_FAILURE.retryAfterMs,
  binding,
  safe,
} = {}) {
  const response = refusalResponse(
    {
      ...PAGE_TRANSIENT_FAILURE,
      message: transientMessage(subjectOf(binding), safe),
      retryable: safe === undefined || safe === true,
    },
    retryAfterMs,
  );
  transientRefusals.set(response, binding);
  return response;
}

/**
 * `response`, or for a transient refusal, the same refusal stated for a
 * tool request's repeat safety (`safeToRepeat`): a write without a nonce is told to
 * reconcile and is not retryable. `signal` is unused; the tool deadline
 * passes it.
 * @param {Response} response
 * @param {RepeatSafety} safe
 * @param {AbortSignal} [_signal]
 * @returns {Promise<Response>}
 */
export async function withRepeatSafety(response, safe, _signal) {
  if (transientRefusals.has(response))
    return pageTransientFailureResponse({ binding: transientRefusals.get(response), safe });
  return response;
}

/**
 * The refusal for an error a stub fetch threw, or the error rethrown.
 * `overloaded` wins over `retryable`: an overloaded object did not run the
 * request, and its refusal asks for a longer, jittered wait
 * (`overloadRetryAfterMs`). `binding` names the namespace in the message and
 * the log line; nothing from the error's message is logged.
 * @param {unknown} error
 * @param {string} [binding]
 * @returns {Response}
 */
export function legibleHostError(error, binding) {
  const err = /** @type {{ overloaded?: unknown; retryable?: unknown } | null | undefined} */ (
    error
  );
  const overloaded = err?.overloaded === true;
  if (!overloaded && err?.retryable !== true) throw error;
  console.warn(
    JSON.stringify({
      service: "nteract-pages-native",
      event: overloaded ? "host.overloaded" : "host.transient_failure",
      ...(typeof binding === "string" && { binding }),
      timestamp: new Date().toISOString(),
    }),
  );
  return overloaded
    ? pageBusyResponse({ retryAfterMs: overloadRetryAfterMs(), binding })
    : pageTransientFailureResponse({ binding });
}

/**
 * The response as the caller should see it. Anything but celld's refusal is
 * returned untouched, body unread. The refusal body is tiny, so reading it
 * costs nothing; a 503 with another short text body passes through with its
 * bytes intact.
 * @param {Response} response
 * @param {string} [binding]
 * @returns {Promise<Response>}
 */
export async function legibleHostRefusal(response, binding) {
  if (!mayBeHostRefusal(response)) return response;
  const text = await response.text();
  if (text.trim() !== HOST_BUSY_TEXT) return new Response(text, response);
  return pageBusyResponse({ binding });
}

/**
 * Wrap a Durable Object namespace so every stub fetch through it answers
 * celld's refusal, and Cloudflare's thrown overload and transient errors,
 * legibly. Other methods and properties pass through.
 * @template T
 * @param {T} namespace
 * @param {string} [binding]
 * @returns {T}
 */
export function legibleNamespace(namespace, binding) {
  if (!namespace || typeof namespace !== "object") return namespace;
  return new Proxy(namespace, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "getByName" || property === "get")
        return (/** @type {unknown[]} */ ...args) =>
          legibleStub(value.apply(target, args), binding);
      return value.bind(target);
    },
  });
}

/**
 * @template T
 * @param {T} stub
 * @param {string} [binding]
 * @returns {T}
 */
function legibleStub(stub, binding) {
  if (!stub || typeof stub !== "object") return stub;
  /** @param {Response} response */
  const legible = (response) =>
    mayBeHostRefusal(response) ? legibleHostRefusal(response, binding) : response;
  /** @param {unknown} error */
  const thrown = (error) => legibleHostError(error, binding);
  return new Proxy(stub, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "fetch") return value.bind(target);
      // No extra turn for an answer that isn't the refusal: the caller's
      // deadline and body reader see the response as soon as the stub has it.
      return (/** @type {unknown[]} */ ...args) => {
        /** @type {unknown} */
        let result;
        try {
          result = value.apply(target, args);
        } catch (error) {
          return Promise.resolve().then(() => thrown(error));
        }
        const thenable = /** @type {{ then?: unknown } | null | undefined} */ (result);
        return typeof thenable?.then === "function"
          ? /** @type {Promise<Response>} */ (result).then(legible, thrown)
          : legible(/** @type {Response} */ (result));
      };
    },
  });
}

const LEGIBLE_NAMESPACES = new Set(["PAGES", "CATALOGS", "PROJECTS"]);

/**
 * The gateway's bindings, with every object namespace made legible. Other
 * bindings are read from `env` only when the gateway asks for them.
 * @template T
 * @param {T} env
 * @returns {T}
 */
export function legibleEnv(env) {
  if (!env || typeof env !== "object") return env;
  /** @type {Map<string, unknown>} */
  const wrapped = new Map();
  return new Proxy(env, {
    get(target, property, receiver) {
      if (typeof property !== "string" || !LEGIBLE_NAMESPACES.has(property))
        return Reflect.get(target, property, receiver);
      if (!wrapped.has(property))
        wrapped.set(
          property,
          legibleNamespace(/** @type {Record<string, unknown>} */ (target)[property], property),
        );
      return wrapped.get(property);
    },
  });
}
