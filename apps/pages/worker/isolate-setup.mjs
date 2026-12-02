// @ts-check
import { oidcDatabase } from "@nteract/session";
import { withAdmissionReason } from "./admission-reasons.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesD1Database} PagesD1Database
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {{ name: "idle" }
 *   | { name: "running"; generation: number; deadline: number }
 *   | { name: "ready" }
 * } SetupState
 * @typedef {{ type: "start"; generation: number; now: number; deadline: number }
 *   | { type: "succeed"; generation: number }
 *   | { type: "fail"; generation: number }
 *   | { type: "expire"; generation: number; now: number }
 * } SetupEvent
 * @typedef {{ state: SetupState; rejected?: string }} SetupResult
 */

/*
 * Shared work in a stateless Worker isolate, for celld 0.6.3.
 *
 * celld 0.6.3 resumes a promise continuation under the request whose I/O
 * settled that promise. If gateway request B awaits a module-level promise
 * that request A created, the rest of B runs inside A, including the Durable
 * Object fetch that B forwards. When A responds, celld drops the timers and
 * I/O that B started, and B never settles. A Page's serialized HTTP queue then
 * waits behind B. Continuations inside Durable Objects keep their own context,
 * so caches used only by objects don't need these helpers.
 *
 * So no gateway request awaits a promise that another request may still be
 * settling. The request that starts the work awaits it. Others wait on their
 * own timers until it settles and then run in their own context. A waiter
 * fails with a retryable 503 after `isolateSetupTimeouts.wait`.
 *
 * Remove these helpers when celld keeps request context across shared
 * promises: `scripts/celld-context-probe.mjs` then exits 0 on the new celld.
 */

/** Mutable so tests can shorten them. `wait` bounds how long a request waits
 * for another request's work; `poll` is the interval of its own timer.
 * `attempt` is how long one setup attempt holds its key: after that the
 * attempt is abandoned and the next request starts another. */
export const isolateSetupTimeouts = { wait: 10_000, poll: 5, attempt: 30_000 };

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The refusals below. Other errors share their code (a stuck serial queue's
// 503, a tool deadline's 504), so `isStartingRefusal` asks this set instead.
/** @type {WeakSet<object>} */
const startingRefusals = new WeakSet();

// Plain fields, not HttpError: auth.mjs imports a module that uses this one.
const waitTimeout = () => {
  const error = withAdmissionReason(
    Object.assign(new Error("Pages is starting. Try again."), {
      status: 503,
      code: "request_timeout",
    }),
    "credential_unverified",
  );
  startingRefusals.add(error);
  return error;
};

/**
 * Whether `error` is the refusal a request gets when it waits too long for
 * this isolate's one-time setup or single-flight work.
 * @param {unknown} error
 * @returns {boolean}
 */
export const isStartingRefusal = (error) =>
  typeof error === "object" && error !== null && startingRefusals.has(error);

// One poll of a waiter's own timer. Callers re-check and claim their key in
// the same synchronous step after it returns.
/**
 * @param {number} deadline
 * @returns {Promise<void>}
 */
async function pause(deadline) {
  if (Date.now() >= deadline) throw waitTimeout();
  await sleep(isolateSetupTimeouts.poll);
}

/**
 * One key's setup lifecycle. States:
 *
 * - `idle`: no setup has succeeded and none is running.
 * - `running`: attempt `generation` holds the key until `deadline`.
 * - `ready`: an attempt succeeded.
 *
 * Events: `start` (a request starts attempt `generation`, held until
 * `deadline`, at `now`); `succeed` or `fail` for attempt `generation`; and
 * `expire` for attempt `generation` at `now`, which its starter sends when the
 * deadline passes. A running attempt past its deadline is abandoned: `expire`
 * or another request's `start` replaces it, and its late `succeed` or `fail`
 * names an old generation, so it changes nothing. Returns `{ state }`, or
 * `{ state, rejected }` unchanged.
 * @param {SetupState} state
 * @param {SetupEvent} event
 * @returns {SetupResult}
 */
export function setupTransition(state, event) {
  /**
   * @param {string} rejected
   * @returns {SetupResult}
   */
  const reject = (rejected) => ({ state, rejected });
  const current = state.name === "running" && state.generation === event.generation;
  switch (event.type) {
    case "start":
      if (state.name === "ready") return reject("setup is ready");
      if (state.name === "running" && event.now < state.deadline)
        return reject("an attempt holds the key");
      return {
        state: { name: "running", generation: event.generation, deadline: event.deadline },
      };
    case "succeed":
      return current ? { state: { name: "ready" } } : reject("not the running attempt");
    case "fail":
      return current ? { state: { name: "idle" } } : reject("not the running attempt");
    case "expire":
      if (!current) return reject("not the running attempt");
      if (event.now < state.deadline) return reject("the attempt has time left");
      return { state: { name: "idle" } };
    default:
      return reject("unknown event");
  }
}

/**
 * What a request does in `state` at `now`: return, wait or start.
 * @param {SetupState} state
 * @param {number} now
 * @returns {"ready" | "wait" | "start"}
 */
export function setupAction(state, now) {
  if (state.name === "ready") return "ready";
  return state.name === "running" && now < state.deadline ? "wait" : "start";
}

/**
 * One-time setup per key for this isolate, such as a D1 schema per binding.
 * The request that starts an attempt awaits it until the attempt's deadline,
 * `isolateSetupTimeouts.attempt`, so slow setup that finishes in time still
 * succeeds. At the deadline the attempt expires: the starter gets a retryable
 * 503, the key is free for the next request, and the abandoned `run` keeps
 * going with no effect. Other requests wait on their own timers for at most
 * `isolateSetupTimeouts.wait` and give up with the same 503. A failed attempt
 * frees the key at once.
 *
 * Abandoning an attempt helps only if `run` holds no shared pending promise of
 * its own: a retry must start fresh work, not await the hung one.
 * @template {object} K
 * @template {unknown[]} A
 * @param {(key: K, ...args: A) => unknown} run
 * @returns {(key: K, ...args: A) => Promise<void>}
 */
export function isolateSetup(run) {
  /** @type {WeakMap<K, SetupState>} */
  const states = new WeakMap();
  let generations = 0;
  /**
   * @param {K} key
   * @param {SetupEvent} event
   * @returns {SetupResult}
   */
  const step = (key, event) => {
    const result = setupTransition(states.get(key) ?? { name: "idle" }, event);
    if (!result.rejected) states.set(key, result.state);
    return result;
  };
  return async (key, ...args) => {
    const deadline = Date.now() + isolateSetupTimeouts.wait;
    for (;;) {
      const action = setupAction(states.get(key) ?? { name: "idle" }, Date.now());
      if (action === "ready") return;
      if (action === "start") break;
      await pause(deadline);
    }
    // Claimed in the same synchronous step as the check above.
    const generation = ++generations;
    const expiresAt = Date.now() + isolateSetupTimeouts.attempt;
    step(key, { type: "start", generation, now: Date.now(), deadline: expiresAt });
    const attempt = Promise.resolve().then(() => run(key, ...args));
    // Settles on this request's own timer; the attempt's late result is
    // fenced by its generation.
    attempt.then(
      () => step(key, { type: "succeed", generation }),
      () => step(key, { type: "fail", generation }),
    );
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(
        () => {
          step(key, { type: "expire", generation, now: Date.now() });
          reject(waitTimeout());
        },
        Math.max(0, expiresAt - Date.now()),
      );
    });
    try {
      await Promise.race([attempt, expired]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Run `work` for one key at a time in this isolate. Use it in front of a
 * library cache that hands every caller the same pending promise: a later
 * caller reaches the cache only after the earlier call settles, so it gets a
 * settled entry or starts its own lookup.
 *
 * The caller running `work` also gives up after `isolateSetupTimeouts.wait`
 * with the same retryable 503. The key stays held until `work` settles, or for
 * `holdMs` after it started if it never does. `holdMs` must exceed the
 * library cache's lifetime for a pending entry, so the next caller after
 * release starts a new lookup instead of meeting the abandoned one.
 * @param {{ holdMs: number }} options
 */
export function isolateSingleFlight({ holdMs }) {
  /** @type {Map<unknown, number>} */
  const running = new Map();
  /**
   * @template T
   * @param {unknown} key
   * @param {() => Promise<T> | T} work
   * @returns {Promise<T>}
   */
  return async (key, work) => {
    const deadline = Date.now() + isolateSetupTimeouts.wait;
    for (;;) {
      const held = running.get(key);
      if (held === undefined || Date.now() >= held) break;
      await pause(deadline);
    }
    const token = Date.now() + holdMs;
    running.set(key, token);
    const release = () => {
      if (running.get(key) === token) running.delete(key);
    };
    const settled = Promise.resolve().then(work);
    settled.then(release, release);
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      return await Promise.race([
        settled,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(waitTimeout()), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

const sessionSchema = isolateSetup(
  /**
   * @param {PagesD1Database} _db
   * @param {PagesEnv & { DB?: PagesD1Database }} env
   */
  (_db, env) => oidcDatabase(/** @type {Parameters<typeof oidcDatabase>[0]} */ (env)),
);

/**
 * Sign-in routes always read the D1 session store. Other routes read it only
 * for a session cookie. Bearer credentials use the OAuth store instead, which
 * sets up its own schema through `isolateSetup`.
 * @param {Request} request
 * @param {boolean} signInHome
 * @returns {boolean}
 */
function readsSessionStore(request, signInHome) {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith("/api/auth/") || pathname === "/oidc") return true;
  return (
    request.headers.has("cookie") && (signInHome || /^\/(?:api\/|oauth\/|mcp$)/.test(pathname))
  );
}

/**
 * Set up the session schema before a gateway route reads the session store.
 * That store caches one schema promise per D1 binding, which the first
 * concurrent requests in a fresh isolate would otherwise all await. Without a
 * D1 binding this does nothing, and the route reports the missing store.
 * @param {Request} request
 * @param {PagesEnv & { DB?: PagesD1Database }} env
 * @param {boolean} [signInHome]
 * @returns {Promise<void>}
 */
export async function sessionStoreReady(request, env, signInHome = false) {
  if (env.DB && readsSessionStore(request, signInHome)) await sessionSchema(env.DB, env);
}
