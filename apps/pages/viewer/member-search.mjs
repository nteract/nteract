// @ts-check
// The share dialog's organization member search: the owner types part of a
// colleague's name and sees up to ten names and avatars from one of their
// organizations (worker/organization-members.mjs). Picking one is a sharing
// change the dialog sends; the host asks Kilo again before it grants.
//
// One pure transition function holds the lifecycle. The stream around it
// waits for typing to pause, asks the host, and cancels a search a newer
// query replaces, so a slow answer never shows over a newer one.
import { isLoopbackHost } from "../shared/public-origin.mjs";
import {
  BehaviorSubject,
  Observable,
  Subject,
  Subscription,
  asyncScheduler,
  catchError,
  debounceTime,
  defer,
  filter,
  map,
  switchMap,
  take,
  tap,
  timer,
} from "rxjs";
import { request } from "./request.mjs";

/**
 * @typedef {{ id: string; name: string; imageUrl: string | null; accountId?: string }} ShownMember
 * @typedef {{ organizationId: string | null; query: string }} MemberSearchInput
 * @typedef {(
 *   | { name: "idle"; organizationId: string | null; query: string }
 *   | { name: "waiting"; organizationId: string | null; query: string }
 *   | { name: "searching"; organizationId: string | null; query: string }
 *   | { name: "results"; organizationId: string | null; query: string; members: ShownMember[] }
 *   | { name: "failed"; organizationId: string | null; query: string; rateLimited: boolean; unavailable: boolean }
 *   | { name: "limited"; organizationId: string | null; query: string; retryAfterMs: number }
 *   | { name: "signin"; organizationId: string | null; query: string }
 *   | { name: "unavailable" }
 * )} MemberSearchState
 * @typedef {(
 *   | { type: "typed"; organizationId: string | null; query: string }
 *   | { type: "started"; organizationId: string | null; query: string }
 *   | { type: "answered"; organizationId: string | null; query: string; members: ShownMember[] }
 *   | { type: "failed"; organizationId: string | null; query: string; error: unknown }
 *   | { type: "resumed" }
 *   | { type: "reset" }
 * )} MemberSearchEvent
 * @typedef {(
 *   input: { organizationId: string | null; query: string },
 *   signal: AbortSignal,
 * ) => import("rxjs").ObservableInput<unknown>} MemberSearchFn
 */

/** How long typing must pause before a search. */
export const MEMBER_SEARCH_DEBOUNCE_MS = 250;
/** A query's length after trimming, as the host takes it. */
export const MIN_MEMBER_QUERY = 2;
export const MAX_MEMBER_QUERY = 100;

/** The directory couldn't answer: a 503, retryable, or a 404 where the
 * deployment has no organization search. */
const UNAVAILABLE = "member_search_unavailable";
/** The owner's sign-in no longer proves the organization or carries a proof. */
const PROOF_REQUIRED = "organization_proof_required";

/** The state before anything is typed.
 * @type {Readonly<MemberSearchState>} */
export const MEMBER_SEARCH_IDLE = Object.freeze({ name: "idle", organizationId: null, query: "" });

/** @param {unknown} query */
const trimmed = (query) => (typeof query === "string" ? query.trim() : "");
/** @param {string} query */
const searchable = (query) => query.length >= MIN_MEMBER_QUERY && query.length <= MAX_MEMBER_QUERY;
/**
 * @param {Exclude<MemberSearchState, { name: "unavailable" }>} state
 * @param {{ organizationId: string | null; query: string }} event
 */
const same = (state, event) =>
  state.organizationId === event.organizationId && state.query === event.query;

/**
 * The picker's lifecycle. States:
 *
 * - `idle`: no query to search, or one too short or too long.
 * - `waiting`: a query is typed and the pause before searching runs.
 * - `searching`: the host is asked about the query.
 * - `results`: `members` for the query, possibly none.
 * - `failed`: this search failed; typing again searches again. `rateLimited`
 *   when the host asked to slow down, `unavailable` when the directory
 *   couldn't answer (a 503: an outage, a timeout, or rules not yet in place).
 * - `limited`: the host asked to wait `retryAfterMs` before searching again.
 *   Typing keeps the latest query, and that query searches once the wait
 *   ends (`resumed`).
 * - `signin`: the owner must sign in again before searching this
 *   organization. Typing again tries again, since another tab may have.
 * - `unavailable`: this deployment has no organization search (a 404).
 *   Final: the dialog hides the picker and email invites stay. A deployment
 *   whose sign-in carried no directory credential never shows the picker.
 *
 * Events: `typed` (`organizationId`, `query`), `started`, `answered`
 * (`members`) and `failed` (`error`), each naming the search it belongs to,
 * `resumed` when a wait ends, and `reset`. An event for any search but the current one changes nothing,
 * so a late answer can't replace a newer query's.
 * @param {MemberSearchState} state
 * @param {MemberSearchEvent} event
 * @returns {MemberSearchState}
 */
export function memberSearchTransition(state, event) {
  if (state.name === "unavailable") return state;
  switch (event.type) {
    case "typed": {
      const query = trimmed(event.query);
      if (state.name === "limited")
        return { ...state, organizationId: event.organizationId, query };
      if (!searchable(query)) return { name: "idle", organizationId: event.organizationId, query };
      if (
        same(state, { organizationId: event.organizationId, query }) &&
        ["searching", "results"].includes(state.name)
      )
        return state;
      return { name: "waiting", organizationId: event.organizationId, query };
    }
    case "started":
      if (!same(state, event) || state.name !== "waiting") return state;
      return { name: "searching", organizationId: state.organizationId, query: state.query };
    case "answered":
      if (!same(state, event) || state.name !== "searching") return state;
      return {
        name: "results",
        organizationId: state.organizationId,
        query: state.query,
        members: event.members,
      };
    case "failed": {
      if (!same(state, event) || state.name !== "searching") return state;
      const err =
        event.error !== null && typeof event.error === "object"
          ? /** @type {{ status?: unknown; code?: unknown; retryAfterMs?: unknown }} */ (
              event.error
            )
          : null;
      if (err?.status === 404) return { name: "unavailable" };
      const base = { organizationId: state.organizationId, query: state.query };
      if (err?.code === PROOF_REQUIRED) return { name: "signin", ...base };
      if (
        err?.status === 429 &&
        typeof err.retryAfterMs === "number" &&
        Number.isSafeInteger(err.retryAfterMs) &&
        err.retryAfterMs > 0
      )
        return { name: "limited", ...base, retryAfterMs: err.retryAfterMs };
      return {
        name: "failed",
        ...base,
        rateLimited: err?.status === 429,
        unavailable: err?.code === UNAVAILABLE,
      };
    }
    case "resumed":
      if (state.name !== "limited") return state;
      return { name: "idle", organizationId: state.organizationId, query: state.query };
    case "reset":
      // A wait the host asked for outlasts a reset.
      if (state.name === "limited") return { ...state, organizationId: null, query: "" };
      return MEMBER_SEARCH_IDLE;
    default:
      return state;
  }
}

/** Only well-formed members reach the picker: `{ id, name, imageUrl }`, with
 * HTTPS pictures, or loopback pictures in local development.
 * @param {unknown} value
 * @param {{ protocol?: string; hostname?: string } | null} [location]
 * @returns {ShownMember[]} */
export function shownMembers(value, location = globalThis.location) {
  const rawMembers =
    value !== null && typeof value === "object"
      ? /** @type {{ members?: unknown }} */ (value).members
      : undefined;
  if (!Array.isArray(rawMembers)) throw Error("The server returned an unexpected answer");
  /** @type {ShownMember[]} */
  const members = [];
  for (const rawEntry of rawMembers) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entry = /** @type {Record<string, unknown>} */ (rawEntry);
    if (typeof entry.id !== "string" || !entry.id || typeof entry.name !== "string") continue;
    const name = entry.name.trim();
    if (!name) continue;
    /** @type {string | null} */
    let imageUrl = null;
    if (typeof entry.image_url === "string" && URL.canParse(entry.image_url)) {
      const url = new URL(entry.image_url);
      const local =
        location?.protocol === "http:" &&
        typeof location.hostname === "string" &&
        isLoopbackHost(location.hostname) &&
        url.protocol === "http:" &&
        isLoopbackHost(url.hostname);
      if (!url.username && !url.password && (url.protocol === "https:" || local))
        imageUrl = url.href;
    }
    members.push({
      id: entry.id,
      name,
      imageUrl,
      ...(entry.account_id === entry.id && { accountId: entry.id }),
    });
  }
  return members;
}

/** Asks the host for `query`'s matches in `organizationId`, cancelled with
 * `signal`. The stream takes the first answer only.
 * @param {{ organizationId: string | null; query: string }} input
 * @param {AbortSignal} signal
 * @param {typeof request} [send] */
export function searchMembers({ organizationId, query }, signal, send = request) {
  return send("/api/organization-members", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organization_id: organizationId, query }),
    signal,
  });
}

/** The search as an Observable: `search` may answer with a Promise or an
 * Observable, and unsubscribing before its first answer aborts it.
 * @param {MemberSearchFn} search
 * @param {MemberSearchInput} input
 * @returns {Observable<unknown>} */
const asked = (search, input) =>
  new Observable((subscriber) => {
    const controller = new AbortController();
    let settled = false;
    const inner = defer(() => search(input, controller.signal)).subscribe({
      next: (value) => {
        settled = true;
        subscriber.next(value);
      },
      error: (error) => {
        settled = true;
        subscriber.error(error);
      },
      complete: () => {
        settled = true;
        subscriber.complete();
      },
    });
    return () => {
      inner.unsubscribe();
      if (!settled) controller.abort();
    };
  });

/**
 * One picker's search. `type(organizationId, query)` feeds it; `state$`
 * holds the transition function's state. A query is searched once typing has
 * paused for `debounceMs` and only while it is still the one waiting, so
 * typing back to the query being searched keeps that search. A 429 that
 * names a wait holds searches until it ends. A newer search
 * or `dispose()` cancels the one in flight; an answer to any search but the
 * current one is ignored by the transition.
 * @param {{
 *   search?: MemberSearchFn;
 *   debounceMs?: number;
 *   scheduler?: import("rxjs").SchedulerLike;
 * }} [options]
 */
export function createMemberSearch({
  search = searchMembers,
  debounceMs = MEMBER_SEARCH_DEBOUNCE_MS,
  scheduler = asyncScheduler,
} = {}) {
  /** @type {BehaviorSubject<MemberSearchState>} */
  const state$ = new BehaviorSubject(MEMBER_SEARCH_IDLE);
  /** @type {Subject<MemberSearchInput>} */
  const input$ = new Subject();
  /** @type {Subscription | null} */
  let waits = null;
  /** @type {Subscription | null} */
  let subscription = null;
  /** @type {number | null} */
  let limitDeadline = null;
  /** @param {number} delayMs */
  const scheduleWait = (delayMs) => {
    waits?.add(
      timer(delayMs, scheduler).subscribe(() => {
        limitDeadline = null;
        dispatch({ type: "resumed" });
        const resumed = state$.value;
        if (resumed.name === "idle" && resumed.query)
          input$.next({ organizationId: resumed.organizationId, query: resumed.query });
      }),
    );
  };
  /** @param {MemberSearchEvent} event */
  const dispatch = (event) => {
    const previous = state$.value;
    const next = memberSearchTransition(previous, event);
    if (next === previous) return;
    if (next.name !== "limited") limitDeadline = null;
    state$.next(next);
    // The host's wait: when it ends, the latest query searches.
    if (next.name === "limited" && previous.name !== "limited") {
      limitDeadline = scheduler.now() + next.retryAfterMs;
      scheduleWait(next.retryAfterMs);
    }
  };
  const pipeline$ = input$.pipe(
    tap((input) => dispatch({ type: "typed", ...input })),
    debounceTime(debounceMs, scheduler),
    map(({ organizationId, query }) => ({ organizationId, query: trimmed(query) })),
    filter((input) => {
      const current = state$.value;
      return current.name === "waiting" && same(current, input);
    }),
    switchMap(({ organizationId, query }) =>
      defer(() => {
        dispatch({ type: "started", organizationId, query });
        return asked(search, { organizationId, query });
      }).pipe(
        take(1),
        map(
          /** @returns {MemberSearchEvent} */
          (value) => ({
            type: "answered",
            organizationId,
            query,
            members: shownMembers(value),
          }),
        ),
        catchError(
          /** @returns {MemberSearchEvent[]} */
          (error) => [{ type: "failed", organizationId, query, error }],
        ),
      ),
    ),
  );
  function activate() {
    if (subscription && !subscription.closed) return;
    waits = new Subscription();
    subscription = pipeline$.subscribe(dispatch);
    // Re-activating after a dispose() clears any search or debounce that
    // dispose() aborted, and re-arms a host wait timer for its remaining time.
    const current = state$.value;
    if (current.name === "waiting" || current.name === "searching") dispatch({ type: "reset" });
    else if (current.name === "limited") {
      const remaining =
        limitDeadline === null
          ? current.retryAfterMs
          : Math.max(0, limitDeadline - scheduler.now());
      scheduleWait(remaining);
    }
  }
  function dispose() {
    subscription?.unsubscribe();
    subscription = null;
    waits?.unsubscribe();
    waits = null;
  }
  activate();
  return {
    state$,
    getState: () => state$.value,
    /**
     * @param {string | null} organizationId
     * @param {string} query
     */
    type(organizationId, query) {
      input$.next({ organizationId, query });
    },
    reset() {
      dispatch({ type: "reset" });
    },
    activate,
    dispose,
  };
}
