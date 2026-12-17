import { oidcDatabase } from "@nteract/session";
import { withAdmissionReason } from "./admission-reasons.ts";
import { holdUntilSettled, type WaitUntilContext } from "./request-hold.ts";

export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type SetupState =
  | { name: "idle" }
  | { name: "running"; generation: number; deadline: number }
  | { name: "ready" };
export type SetupEvent =
  | { type: "start"; generation: number; now: number; deadline: number }
  | { type: "succeed"; generation: number }
  | { type: "fail"; generation: number }
  | { type: "expire"; generation: number; now: number };
export type SetupResult = { state: SetupState; rejected?: string };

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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// The refusals below. Other errors share their code (a stuck serial queue's
// 503, a tool deadline's 504), so `isStartingRefusal` asks this set instead.

const startingRefusals: WeakSet<object> = new WeakSet();

// Plain fields, not HttpError: auth.ts imports a module that uses this one.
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
 */
export const isStartingRefusal = (error: unknown): boolean =>
  typeof error === "object" && error !== null && startingRefusals.has(error);

/**
 * Await `admission`, the first wait of a request, and tell a caller refused
 * there that the request changed nothing. Use it only before a route writes or
 * dispatches anything. Setup can also time out after a write (an upload's
 * second access check, a purge's tag delete), so the refusal itself makes no
 * such claim.
 */
export async function beforeAnyChange<T>(admission: Promise<T>): Promise<T> {
  try {
    return await admission;
  } catch (error) {
    if (isStartingRefusal(error))
      (error as Error).message = "Pages is starting; no changes were made. Try again.";
    throw error;
  }
}

// One poll of a waiter's own timer. Callers re-check and claim their key in
// the same synchronous step after it returns.

async function pause(deadline: number): Promise<void> {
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
 */
export function setupTransition(state: SetupState, event: SetupEvent): SetupResult {
  const reject = (rejected: string): SetupResult => ({ state, rejected });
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
 */
export function setupAction(state: SetupState, now: number): "ready" | "wait" | "start" {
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
 */
export function isolateSetup<K extends object, A extends unknown[]>(
  run: (key: K, ...args: A) => unknown,
): (key: K, ctx?: WaitUntilContext, ...args: A) => Promise<void> {
  const states: WeakMap<K, SetupState> = new WeakMap();
  let generations = 0;

  const step = (key: K, event: SetupEvent): SetupResult => {
    const result = setupTransition(states.get(key) ?? { name: "idle" }, event);
    if (!result.rejected) states.set(key, result.state);
    return result;
  };
  return async (key, ctx, ...args) => {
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

    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          step(key, { type: "expire", generation, now: Date.now() });
          reject(waitTimeout());
        },
        Math.max(0, expiresAt - Date.now()),
      );
    });
    // A disconnected starter can lose both its I/O and timer, leaving
    // other requests waiting for the full lease. Hold only its bounded
    // setup, never a waiter or the sign-in work that follows.
    const result = Promise.race([attempt, expired]);
    try {
      holdUntilSettled(ctx, result);
      await result;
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
 */
export function isolateSingleFlight({ holdMs }: { holdMs: number }) {
  const running: Map<unknown, number> = new Map();

  return async <T>(key: unknown, work: () => Promise<T> | T): Promise<T> => {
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

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        settled,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(waitTimeout()), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

const sessionSchema = isolateSetup(
  (_db: PagesD1Database, env: PagesEnv & { DB?: PagesD1Database }) =>
    oidcDatabase(env as Parameters<typeof oidcDatabase>[0]),
);

/**
 * Sign-in routes always read the D1 session store. Other routes read it only
 * for a session cookie. Bearer credentials use the OAuth store instead, which
 * sets up its own schema through `isolateSetup`.
 */
function readsSessionStore(request: Request, signInHome: boolean): boolean {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith("/api/auth/") || pathname === "/oidc") return true;
  return (
    request.headers.has("cookie") && (signInHome || /^\/(?:api\/|oauth\/|mcp$)/.test(pathname))
  );
}

/**
 * Set up the session schema before a gateway route reads the session store.
 * The store caches successful setup. Serialize concurrent first calls here
 * so only one request runs the schema statements per binding.
 */
export async function sessionStoreReady(
  request: Request,
  env: PagesEnv & { DB?: PagesD1Database },
  signInHome: boolean = false,
  ctx?: WaitUntilContext,
): Promise<void> {
  if (env.DB && readsSessionStore(request, signInHome)) await sessionSchema(env.DB, ctx, env);
}
