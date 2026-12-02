// @ts-check
// What a link to another Page or to a Project shows this tab's reader, read
// with this tab's own session (worker/link-previews.mjs):
//
// - a Page: its title, state and edit time (`/p/<id>/meta.json`) and its
//   first-screen card (`/p/<id>/card.json`);
// - a Project: its title, description and role
//   (`/project/<id>/meta.json`) and its content document's first-screen
//   card (`/project/<id>/card.json`).
//
// Nothing about the target is stored with the link; every reader resolves
// it for themselves, when they look.
//
// One PageRefs per tab, in memory only (never IndexedDB). A target is `{
// kind, id }`, kind "page" or "project" (pageTarget, projectTarget); each
// target has a ref per file ("meta", "card") for the signed-in account,
// keyed by kind, id and file (refKey), so a Page and a Project never share
// a ref. Each ref follows the page-ref machine below: idle → requested →
// readable, unavailable or failed; a readable answer goes stale after
// PAGE_REF_TTL_MS and an unavailable one sooner, after
// PAGE_REF_UNAVAILABLE_TTL_MS, and a failure may be asked again after a
// backoff. Concurrent asks share one request, and at most
// PAGE_REF_CONCURRENCY requests run at once, of both kinds (the
// page-ref-pool machine). Another account or sign-out drops every ref,
// aborts the requests in flight and cancels the timers, as the library's
// listing cache forgets an account (main.jsx forgetAccountData).
//
// A refusal (a ref request's own 401, or a tool call's that the shell
// handles, main.jsx forgetRefusedAccountData) drops every ref the same way
// and holds the tab (the page-ref-access machine): `want` asks nothing,
// whoever calls it, until a session answer names the refs' own account
// (`session`, from main.jsx onSession), which releases the hold. A session
// answer for another account, or none, releases nothing: the shell moves
// the refs with `account` (sign-out or an account the tab shows), which
// starts the access over. A release that is followed by another refusal
// with no ref answered in between waits before the next release, on the
// ref backoff (2 s doubling to 60 s). So while every ref route keeps
// answering 401 and the session keeps answering "signed in", each release
// sends at most PAGE_REF_CONCURRENCY (6) requests, and each release after
// the first waits 2, 4, 8, 16, 32 and then 60 s past the session answer
// that follows the refusal before it: at most 36 requests over the first
// six releases (62 s), then at most 6 a minute. A readable or 404 answer
// resets the count, so a host that refuses some routes and answers others
// releases with no wait, at the pace of the session check.
//
// Refs load on intent: `want(target, files)`. The hover card asks, urgent,
// (PageLinkCard.jsx) when a reader points at or focuses a link. Chits and
// labeled Page and Project links ask for meta, not urgent, when an editor
// draws them (page-chits.mjs), so an intent the reader has now goes out
// before theirs: N distinct targets cost N asks. A drawn chit asks again
// whenever its answer goes stale. A labeled link asks by the cause of each
// pass (page-chits.mjs labeledLinkAsks): after the first draw, only a stale
// unavailable answer while the tab is visible, every 15 s (a failed recheck
// of one on its backoff, at most a minute apart); a stale answer
// of any kind when the reader comes back to the tab; and through the card
// on a hover. A hidden tab asks for labeled links only when an editor draws.
import { timer } from "rxjs";
import { defineMachine, reject } from "../shared/machine.mjs";
import { getJson } from "./request.mjs";
import { Store } from "./store.mjs";

/**
 * @typedef {"page" | "project"} RefTargetKind
 * @typedef {"meta" | "card"} RefFile
 * @typedef {{ kind: RefTargetKind; id: string }} RefTarget
 * @typedef {{ blocks: unknown[]; [key: string]: unknown }} PageCardLike
 * @typedef {{
 *   title: string;
 *   state: "active" | "trashed";
 *   role: string | null;
 *   content_updated_at: string | null;
 * }} PageRefMeta
 * @typedef {{
 *   title: string;
 *   description: string;
 *   role: string | null;
 * }} ProjectRefMeta
 * @typedef {{ card: PageCardLike | null }} CardRefValue
 * @typedef {{
 *   title?: string;
 *   state?: "active" | "trashed";
 *   description?: string;
 *   role?: string | null;
 *   content_updated_at?: string | null;
 *   card?: PageCardLike | null;
 *   [key: string]: unknown;
 * }} PageRefValue
 * @typedef {{ name: "readable"; value: PageRefValue } | { name: "unavailable" }} PageRefSettledLast
 * @typedef {
 *   | { name: "idle" }
 *   | { name: "requested"; last: PageRefSettledLast | null; attempts: number }
 *   | { name: "readable"; value: PageRefValue; stale: boolean }
 *   | { name: "unavailable"; stale: boolean }
 *   | { name: "failed"; last: PageRefSettledLast | null; attempts: number; ready: boolean }
 * } PageRefState
 * @typedef {
 *   | { type: "wanted" }
 *   | { type: "answered"; value: PageRefValue }
 *   | { type: "refused" }
 *   | { type: "failed" }
 *   | { type: "expired" }
 *   | { type: "retry" }
 * } PageRefEvent
 * @typedef {
 *   | { type: "fetch" }
 *   | { type: "expire"; ms: number }
 *   | { type: "backoff"; ms: number }
 * } PageRefEffect
 * @typedef {"quiet" | "busy" | "full"} PageRefPoolStateName
 * @typedef {{
 *   name: PageRefPoolStateName;
 *   waiting: number;
 *   busy: number;
 *   slots: number;
 * }} PageRefPoolState
 * @typedef {{ type: "queued" } | { type: "settled" }} PageRefPoolEvent
 * @typedef {{ type: "send" }} PageRefPoolEffect
 * @typedef {
 *   | { name: "open"; strikes: number }
 *   | { name: "held"; strikes: number }
 *   | { name: "cooling"; strikes: number }
 * } PageRefAccessState
 * @typedef {
 *   | { type: "refused" }
 *   | { type: "confirmed" }
 *   | { type: "cooled" }
 *   | { type: "answered" }
 * } PageRefAccessEvent
 * @typedef {
 *   | { type: "drop" }
 *   | { type: "wait"; ms: number }
 *   | { type: "cancel" }
 * } PageRefAccessEffect
 * @typedef {{
 *   principal: string | null;
 *   refs: Map<string, PageRefState>;
 *   access: PageRefAccessState;
 * }} PageRefStoreState
 * @typedef {{ key: string; target: RefTarget; file: RefFile }} QueuedRefRequest
 * @typedef {(path: string, options?: { signal?: AbortSignal }) => Promise<unknown>} RefJsonGetter
 */

/** How long a readable answer is fresh. */
export const PAGE_REF_TTL_MS = 60_000;
/** How long an unavailable answer is fresh. Shorter: the routes' one 404
 * also stands for a host that didn't answer in time, which a reader should
 * see recover soon. */
export const PAGE_REF_UNAVAILABLE_TTL_MS = 15_000;
/** The first wait before a failed ref may ask again; it doubles per failure. */
export const PAGE_REF_BACKOFF_MS = 2_000;
/** The longest wait before a failed ref may ask again. */
export const PAGE_REF_BACKOFF_MAX_MS = 60_000;
/** Requests this tab runs at once. */
export const PAGE_REF_CONCURRENCY = 6;
/** What a ref is for: a Page or a Project.
 * @type {readonly RefTargetKind[]} */
export const PAGE_REF_TARGETS = Object.freeze(["page", "project"]);

/** A Page target.
 * @param {string} id
 * @returns {{ kind: "page"; id: string }} */
export const pageTarget = (id) => ({ kind: "page", id });
/** A Project target.
 * @param {string} id
 * @returns {{ kind: "project"; id: string }} */
export const projectTarget = (id) => ({ kind: "project", id });

/** The wait before a ref that has failed `attempts` times asks again.
 * @param {number} attempts
 * @returns {number} */
export const backoffMs = (attempts) =>
  Math.min(PAGE_REF_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), PAGE_REF_BACKOFF_MAX_MS);

/** @param {unknown} last */
const settledLast = (last) => {
  if (last === null) return;
  if (last && typeof last === "object") {
    const record = /** @type {Record<string, unknown>} */ (last);
    if (record.name === "readable" && record.value && typeof record.value === "object") return;
    if (record.name === "unavailable") return;
  }
  throw Error("last must be null, readable with a value, or unavailable");
};
/** @param {Record<string, unknown>} state */
const attemptsOf = (state) => {
  if (typeof state.attempts !== "number" || !Number.isInteger(state.attempts) || state.attempts < 0)
    throw Error("attempts must be a count");
};

/** @type {PageRefState} */
const INITIAL_REF_STATE = { name: "idle" };

/**
 * One linked Page's or Project's answer of one file, for this tab's account.
 *
 * States:
 * - idle: never asked.
 * - requested: a request is queued or running. `last` is the settled answer
 *   it refreshes (readable or unavailable) or null, so a reader keeps seeing
 *   the old title while a stale one is asked again; `attempts` counts the
 *   failures before it.
 * - readable: `value` is the answer; `stale` once PAGE_REF_TTL_MS passed.
 * - unavailable: the routes' one 404, which says nothing about why: the
 *   reader can't open the Page, or its host didn't answer. `stale` once
 *   PAGE_REF_UNAVAILABLE_TTL_MS passed.
 * - failed: the request failed; `attempts` failures in a row. `ready` once
 *   the backoff passed, so the next ask goes out. `last` as in requested.
 *
 * Events: `wanted` (someone wants the answer), `answered` (`value`),
 * `refused` (404), `failed`, `expired` (the TTL timer), `retry` (the backoff
 * timer).
 *
 * Effects: `fetch`, `expire` (arm the TTL timer, `ms`) and `backoff` (arm the
 * retry timer, `ms`).
 */
export const pageRefMachine = defineMachine({
  name: "page-ref",
  states: ["idle", "requested", "readable", "unavailable", "failed"],
  events: ["wanted", "answered", "refused", "failed", "expired", "retry"],
  initial: INITIAL_REF_STATE,
  unreachable: [
    ["idle", "answered", "an idle ref has no request"],
    ["idle", "refused", "an idle ref has no request"],
    ["idle", "failed", "an idle ref has no request"],
    ["idle", "expired", "an idle ref has no timer"],
    ["idle", "retry", "an idle ref has no timer"],
    ["requested", "expired", "a ref asks again only after its TTL timer fired"],
    ["requested", "retry", "a ref asks again only after its backoff timer fired"],
    ["readable", "answered", "a settled ref has no request"],
    ["readable", "refused", "a settled ref has no request"],
    ["readable", "failed", "a settled ref has no request"],
    ["readable", "retry", "only a failed ref backs off"],
    ["unavailable", "answered", "a settled ref has no request"],
    ["unavailable", "refused", "a settled ref has no request"],
    ["unavailable", "failed", "a settled ref has no request"],
    ["unavailable", "retry", "only a failed ref backs off"],
    ["failed", "answered", "a failed ref has no request"],
    ["failed", "refused", "a failed ref has no request"],
    ["failed", "failed", "a failed ref has no request"],
    ["failed", "expired", "a failed ref has no TTL timer"],
  ],
  cases: {
    "readable/wanted": ["fresh", "stale"],
    "unavailable/wanted": ["fresh", "stale"],
    "readable/expired": ["fresh", "stale"],
    "unavailable/expired": ["fresh", "stale"],
    "failed/wanted": ["backing-off", "ready"],
    "failed/retry": ["backing-off", "ready"],
  },
  validate: {
    states: {
      /** @param {Record<string, unknown>} state */
      requested: (state) => {
        settledLast(state.last);
        attemptsOf(state);
      },
      /** @param {Record<string, unknown>} state */
      readable: (state) => {
        if (!state.value || typeof state.value !== "object") throw Error("readable needs a value");
        if (typeof state.stale !== "boolean") throw Error("stale must be a boolean");
      },
      /** @param {Record<string, unknown>} state */
      unavailable: (state) => {
        if (typeof state.stale !== "boolean") throw Error("stale must be a boolean");
      },
      /** @param {Record<string, unknown>} state */
      failed: (state) => {
        settledLast(state.last);
        attemptsOf(state);
        if (typeof state.attempts !== "number" || state.attempts < 1)
          throw Error("a failed ref failed at least once");
        if (typeof state.ready !== "boolean") throw Error("ready must be a boolean");
      },
    },
    events: {
      /** @param {Record<string, unknown>} event */
      answered: (event) => {
        if (!event.value || typeof event.value !== "object") throw Error("answered needs a value");
      },
    },
    effects: {
      fetch: () => {},
      /** @param {Record<string, unknown>} effect */
      expire: (effect) => {
        if (!(typeof effect.ms === "number" && effect.ms > 0)) throw Error("expire needs ms");
      },
      /** @param {Record<string, unknown>} effect */
      backoff: (effect) => {
        if (!(typeof effect.ms === "number" && effect.ms > 0)) throw Error("backoff needs ms");
      },
    },
  },
  /**
   * @param {PageRefState} state
   * @param {PageRefEvent} event
   * @returns {import("../shared/machine.mjs").TransitionResult<PageRefState, PageRefEffect>}
   */
  transition(state, event) {
    switch (event.type) {
      case "wanted": {
        if (state.name === "idle")
          return {
            state: { name: "requested", last: null, attempts: 0 },
            effects: [{ type: "fetch" }],
          };
        if (state.name === "requested") return reject(state, "already requested");
        if (state.name === "failed") {
          if (!state.ready) return reject(state, "backing off");
          return {
            state: { name: "requested", last: state.last, attempts: state.attempts },
            effects: [{ type: "fetch" }],
          };
        }
        // readable or unavailable
        if (!state.stale) return reject(state, "fresh");
        /** @type {PageRefSettledLast} */
        const last =
          state.name === "readable"
            ? { name: "readable", value: state.value }
            : { name: "unavailable" };
        return {
          state: { name: "requested", last, attempts: 0 },
          effects: [{ type: "fetch" }],
        };
      }
      case "answered":
        // requested only (see unreachable).
        return {
          state: { name: "readable", value: event.value, stale: false },
          effects: [{ type: "expire", ms: PAGE_REF_TTL_MS }],
        };
      case "refused":
        return {
          state: { name: "unavailable", stale: false },
          effects: [{ type: "expire", ms: PAGE_REF_UNAVAILABLE_TTL_MS }],
        };
      case "failed": {
        // requested only (see unreachable).
        const current = /** @type {Extract<PageRefState, { name: "requested" }>} */ (state);
        const attempts = current.attempts + 1;
        return {
          state: { name: "failed", last: current.last, attempts, ready: false },
          effects: [{ type: "backoff", ms: backoffMs(attempts) }],
        };
      }
      case "expired": {
        // readable or unavailable only (see unreachable).
        const current = /** @type {Extract<PageRefState, { name: "readable" | "unavailable" }>} */ (
          state
        );
        if (current.stale) return reject(state, "already stale");
        return { state: { ...current, stale: true }, effects: [] };
      }
      case "retry": {
        // failed only (see unreachable).
        const current = /** @type {Extract<PageRefState, { name: "failed" }>} */ (state);
        if (current.ready) return reject(state, "already ready");
        return { state: { ...current, ready: true }, effects: [] };
      }
    }
    const unknownEvent = /** @type {{ type?: unknown }} */ (event);
    throw new Error(`unknown event ${unknownEvent.type}`);
  },
});

export const IDLE_REF = pageRefMachine.initial;

/** @param {Record<string, unknown>} state */
const poolCounts = (state) => {
  for (const key of ["waiting", "busy", "slots"]) {
    const value = state[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
      throw Error(`${key} must be a count`);
  }
  const slots = /** @type {number} */ (state.slots);
  const busy = /** @type {number} */ (state.busy);
  if (slots < 1) throw Error("slots must be positive");
  if (busy > slots) throw Error("busy can't pass slots");
};

/** The pool's state name for its counts.
 * @param {{ waiting: number; busy: number; slots: number }} counts
 * @returns {PageRefPoolState} */
const poolNamed = (counts) => ({
  ...counts,
  name: counts.waiting > 0 ? "full" : counts.busy > 0 ? "busy" : "quiet",
});

/** @type {PageRefPoolState} */
const INITIAL_POOL_STATE = { name: "quiet", waiting: 0, busy: 0, slots: PAGE_REF_CONCURRENCY };

/**
 * When refs' requests go out: at most `slots` at once.
 *
 * States carry `waiting` (requests queued), `busy` (running) and `slots`.
 * - quiet: nothing runs or waits.
 * - busy: requests run and a slot may be free; nothing waits.
 * - full: every slot is busy and requests wait.
 *
 * Events: `queued` (a ref asked), `settled` (a request ended, however).
 * Effects: `send`, which starts the next waiting request. Which one is the
 * loader's queue: an urgent ask goes first.
 */
export const pageRefPoolMachine = defineMachine({
  name: "page-ref-pool",
  states: ["quiet", "busy", "full"],
  events: ["queued", "settled"],
  initial: INITIAL_POOL_STATE,
  cases: { "busy/queued": ["sent", "waits"], "full/settled": ["sent", "sent-drained"] },
  validate: {
    states: {
      /** @param {Record<string, unknown>} state */
      quiet: (state) => {
        poolCounts(state);
        if (state.waiting || state.busy) throw Error("quiet has nothing running or waiting");
      },
      /** @param {Record<string, unknown>} state */
      busy: (state) => {
        poolCounts(state);
        if (state.waiting) throw Error("busy has nothing waiting");
        if (!state.busy) throw Error("busy runs a request");
      },
      /** @param {Record<string, unknown>} state */
      full: (state) => {
        poolCounts(state);
        if (!state.waiting) throw Error("full has a request waiting");
        if (state.busy !== state.slots) throw Error("full has every slot busy");
      },
    },
    effects: { send: () => {} },
  },
  /**
   * @param {PageRefPoolState} state
   * @param {PageRefPoolEvent} event
   * @returns {import("../shared/machine.mjs").TransitionResult<PageRefPoolState, PageRefPoolEffect>}
   */
  transition(state, event) {
    const { waiting, busy, slots } = state;
    switch (event.type) {
      case "queued":
        if (busy < slots)
          return {
            state: poolNamed({ waiting, busy: busy + 1, slots }),
            effects: [{ type: "send" }],
          };
        return { state: poolNamed({ waiting: waiting + 1, busy, slots }), effects: [] };
      case "settled":
        if (busy === 0) return reject(state, "no request is running");
        if (waiting > 0)
          return {
            state: poolNamed({ waiting: waiting - 1, busy, slots }),
            effects: [{ type: "send" }],
          };
        return { state: poolNamed({ waiting, busy: busy - 1, slots }), effects: [] };
    }
  },
});

/**
 * @param {Record<string, unknown>} state
 * @param {number} least
 */
const strikesOf = (state, least) => {
  if (
    typeof state.strikes !== "number" ||
    !Number.isInteger(state.strikes) ||
    state.strikes < least
  )
    throw Error(`strikes must be a count of at least ${least}`);
};

/** @type {PageRefAccessState} */
const INITIAL_ACCESS_STATE = { name: "open", strikes: 0 };

/**
 * Whether this tab may ask for refs.
 *
 * States carry `strikes`: refusals since a ref was last answered (readable
 * or the routes' 404; either way the server knew the session).
 * - open: `want` asks.
 * - held: a refusal dropped every ref; `want` asks nothing until a session
 *   answer names the same account.
 * - cooling: the session named the same account after a refusal that
 *   followed a release with no answer between; the release waits for the
 *   cool timer.
 *
 * Events: `refused` (a 401, the refs' own or the shell's), `confirmed` (a
 * session answer named the tab's account), `cooled` (the cool timer),
 * `answered` (a ref request was answered). A session answer naming another
 * account, or none, isn't an event; a move to another account
 * (PageRefs.account or clear) starts this machine over.
 *
 * Effects: `drop` (abort the requests in flight, cancel the ref timers and
 * empty the refs), `wait` (arm the cool timer, `ms`) and `cancel` (clear
 * it). A release is the move to open itself: the store change is what
 * drawn links react to.
 */
export const pageRefAccessMachine = defineMachine({
  name: "page-ref-access",
  states: ["open", "held", "cooling"],
  events: ["refused", "confirmed", "cooled", "answered"],
  initial: INITIAL_ACCESS_STATE,
  unreachable: [
    ["open", "cooled", "the cool timer runs only while cooling"],
    ["held", "cooled", "a refusal while cooling cancels the cool timer"],
    ["held", "answered", "a hold aborts every request, and want asks nothing while held"],
    ["cooling", "answered", "cooling follows a hold, and want asks nothing while cooling"],
  ],
  cases: {
    "open/answered": ["forgiven", "clean"],
    "held/confirmed": ["first", "repeat"],
  },
  validate: {
    states: {
      /** @param {Record<string, unknown>} state */
      open: (state) => strikesOf(state, 0),
      /** @param {Record<string, unknown>} state */
      held: (state) => strikesOf(state, 1),
      /** @param {Record<string, unknown>} state */
      cooling: (state) => strikesOf(state, 2),
    },
    effects: {
      drop: () => {},
      /** @param {Record<string, unknown>} effect */
      wait: (effect) => {
        if (!(typeof effect.ms === "number" && effect.ms > 0)) throw Error("wait needs ms");
      },
      cancel: () => {},
    },
  },
  /**
   * @param {PageRefAccessState} state
   * @param {PageRefAccessEvent} event
   * @returns {import("../shared/machine.mjs").TransitionResult<PageRefAccessState, PageRefAccessEffect>}
   */
  transition(state, event) {
    switch (event.type) {
      case "refused":
        if (state.name === "held") return reject(state, "already held");
        if (state.name === "cooling")
          return { state: { name: "held", strikes: state.strikes }, effects: [{ type: "cancel" }] };
        return {
          state: { name: "held", strikes: state.strikes + 1 },
          effects: [{ type: "drop" }],
        };
      case "confirmed":
        if (state.name === "open") return reject(state, "not held");
        if (state.name === "cooling") return reject(state, "already cooling");
        if (state.strikes === 1) return { state: { name: "open", strikes: 1 }, effects: [] };
        return {
          state: { name: "cooling", strikes: state.strikes },
          effects: [{ type: "wait", ms: backoffMs(state.strikes - 1) }],
        };
      case "cooled":
        // cooling only (see unreachable).
        return { state: { name: "open", strikes: state.strikes }, effects: [] };
      case "answered":
        // open only (see unreachable).
        if (state.strikes === 0) return reject(state, "no strikes");
        return { state: { name: "open", strikes: 0 }, effects: [] };
    }
    const unknownEvent = /** @type {{ type?: unknown }} */ (event);
    throw new Error(`unknown event ${unknownEvent.type}`);
  },
});

/** Whether a PageRefs store state lets `want` ask: the access is open.
 * @param {Pick<PageRefStoreState, "access">} state
 * @returns {boolean} */
export const asking = (state) => state.access.name === "open";

/** A ref's key in the store: the target's kind and id, and the file.
 * @param {RefTarget} target
 * @param {RefFile} file
 * @returns {string} */
export const refKey = (target, file) => `${target.kind}:${target.id}:${file}`;

/** The path of `target`'s `file` route.
 * @param {RefTarget} target
 * @param {RefFile} file
 * @returns {string} */
export function refPath(target, file) {
  const prefix = target.kind === "project" ? "project" : "p";
  return `/${prefix}/${encodeURIComponent(target.id)}/${file}.json`;
}

/** A Page meta.json answer's fields, or null when it isn't one for `pageId`.
 * @param {unknown} body
 * @param {string} pageId
 * @returns {PageRefMeta | null} */
export function readMeta(body, pageId) {
  if (!body || typeof body !== "object") return null;
  const record = /** @type {Record<string, unknown>} */ (body);
  if (record.v !== 1 || record.page_id !== pageId || typeof record.title !== "string") return null;
  if (record.state !== "active" && record.state !== "trashed") return null;
  return {
    title: record.title,
    state: record.state,
    role: typeof record.role === "string" ? record.role : null,
    content_updated_at:
      typeof record.content_updated_at === "string" ? record.content_updated_at : null,
  };
}

/** A Project meta.json answer's fields, or null when it isn't one for
 * `projectId`.
 * @param {unknown} body
 * @param {string} projectId
 * @returns {ProjectRefMeta | null} */
export function readProjectMeta(body, projectId) {
  if (!body || typeof body !== "object") return null;
  const record = /** @type {Record<string, unknown>} */ (body);
  if (record.v !== 1 || record.kind !== "project" || record.project_id !== projectId) return null;
  if (typeof record.title !== "string") return null;
  return {
    title: record.title,
    description: typeof record.description === "string" ? record.description : "",
    role: typeof record.role === "string" ? record.role : null,
  };
}

/** A card.json answer's card (null when there's none yet), or undefined
 * when it isn't one for `target`. A Page's answer names `page_id`, a
 * Project's `project_id`. A bare ID is a Page.
 * @param {unknown} body
 * @param {string | RefTarget} target
 * @returns {PageCardLike | null | undefined} */
export function readCard(body, target) {
  if (!body || typeof body !== "object") return undefined;
  const record = /** @type {Record<string, unknown>} */ (body);
  const { kind, id } = typeof target === "string" ? pageTarget(target) : target;
  const named = kind === "project" ? record.project_id : record.page_id;
  if (record.v !== 1 || named !== id || !("card" in record)) return undefined;
  const card = record.card;
  if (card && typeof card === "object") {
    const cardRecord = /** @type {Record<string, unknown>} */ (card);
    if (Array.isArray(cardRecord.blocks)) return /** @type {PageCardLike} */ (cardRecord);
  }
  return null;
}

/** The refusal code of `kind`'s routes.
 * @type {Record<RefTargetKind, string>} */
const REFUSED = { page: "page_unavailable", project: "project_unavailable" };

/** What a ref shows now: its settled answer, or the one it refreshes.
 * @param {PageRefState} ref
 * @returns {PageRefSettledLast | Extract<PageRefState, { name: "readable" | "unavailable" }> | null} */
export function settledOf(ref) {
  if (ref.name === "readable" || ref.name === "unavailable") return ref;
  return "last" in ref ? (ref.last ?? null) : null;
}

/**
 * The refs of one tab.
 *
 * - `get(path, { signal })` reads a JSON route; it rejects with the
 *   server's `status` and `code` (request.mjs getJson, which also reports a
 *   401 as signed out).
 * - `scheduler` runs the TTL and backoff timers; tests pass a virtual one.
 *
 * The store holds `{ principal, refs, access }`: the account, a Map of ref
 * states by refKey, and the page-ref-access state (`asking` reads it). React
 * reads it with useStore.
 */
export class PageRefs {
  /** @type {PageRefPoolState} */
  #pool = pageRefPoolMachine.initial;
  /** Keys whose request waits for a slot, in the order they go out.
   * @type {QueuedRefRequest[]} */
  #queue = [];
  #abort = new AbortController();
  /** The running TTL or backoff timer of each key.
   * @type {Map<string, import("rxjs").Subscription>} */
  #timers = new Map();
  /** The cool timer, while the access is cooling.
   * @type {import("rxjs").Subscription | null} */
  #cooling = null;

  /**
   * @param {{
   *   get?: RefJsonGetter;
   *   scheduler?: import("rxjs").SchedulerLike;
   *   concurrency?: number;
   * }} [options]
   */
  constructor({ get = getJson, scheduler, concurrency = PAGE_REF_CONCURRENCY } = {}) {
    this.get = get;
    this.scheduler = scheduler;
    this.concurrency = concurrency;
    this.#pool = { ...pageRefPoolMachine.initial, slots: concurrency };
    /** @type {PageRefStoreState} */
    const initialStore = {
      principal: null,
      refs: new Map(),
      access: pageRefAccessMachine.initial,
    };
    this.store = new Store(initialStore);
  }

  /** The signed-in account, or null.
   * @returns {string | null} */
  get principal() {
    return this.store.snapshot().principal;
  }

  /** The account this tab is signed in as now, or null. Another account
   * drops every ref and starts the access over.
   * @param {string | null | undefined} principal */
  account(principal) {
    if ((principal ?? null) === this.principal) return;
    this.clear(principal ?? null);
  }

  /** A session answer named `principal` (null: signed out). The refs' own
   * account releases a hold, at once or after the cool timer. Any other
   * principal does nothing here: the tab may keep showing an account the
   * session no longer names (a live Page keeps its original account), and
   * only `account`, from the account the tab shows, moves the refs to
   * another.
   * @param {string | null | undefined} principal */
  session(principal) {
    if ((principal ?? null) !== this.principal) return;
    this.#access({ type: "confirmed" });
  }

  /** The server refused this tab's session (a 401): drop every ref and ask
   * nothing until a session answer (`session`). */
  refused() {
    this.#access({ type: "refused" });
  }

  /** Drop every ref: abort the requests in flight, cancel the timers and
   * empty the queue. The account and its access stay unless `principal`
   * names another, which starts the access over.
   * @param {string | null} [principal] */
  clear(principal = this.principal) {
    const restart = principal !== this.principal;
    if (restart) this.#cool(null);
    this.#drop();
    this.store.update((state) => ({
      principal,
      refs: new Map(),
      access: restart ? pageRefAccessMachine.initial : state.access,
    }));
  }

  /** The ref for `target`'s `file`.
   * @param {RefTarget} target
   * @param {RefFile} file
   * @returns {PageRefState} */
  ref(target, file) {
    return this.store.snapshot().refs.get(refKey(target, file)) ?? IDLE_REF;
  }

  /** Ask for `target`'s `files`. An ask already running, or a fresh answer,
   * asks nothing, and so does every ask while the access is held or
   * cooling; an `urgent` ask goes before the ones already waiting.
   * @param {RefTarget | null | undefined} target
   * @param {readonly RefFile[]} [files]
   * @param {{ urgent?: boolean }} [options] */
  want(target, files = ["meta"], { urgent = false } = {}) {
    const state = this.store.snapshot();
    if (!state.principal || !asking(state) || !target || !PAGE_REF_TARGETS.includes(target.kind))
      return;
    if (typeof target.id !== "string" || !target.id) return;
    const results = this.#steps(
      files.map((file) => /** @type {const} */ ([refKey(target, file), { type: "wanted" }])),
    );
    const fetches = files.filter((_, index) => results[index].effects.length > 0);
    const keys = fetches.map((file) => ({ key: refKey(target, file), target, file }));
    if (urgent) this.#queue.unshift(...keys);
    else this.#queue.push(...keys);
    for (let index = 0; index < keys.length; index++) this.#dispatch({ type: "queued" });
  }

  /** Stop the timers, for tests and teardown. */
  dispose() {
    this.#cool(null);
    this.clear();
  }

  /** Step the access machine and run its effects. A drop and the new access
   * land in one store update, so no subscriber sees the refs empty while
   * the access is still open.
   * @param {PageRefAccessEvent} event */
  #access(event) {
    const result = pageRefAccessMachine.step(this.store.snapshot().access, event);
    if (result.rejected) return;
    let dropped = false;
    for (const effect of result.effects)
      if (effect.type === "drop") {
        this.#drop();
        dropped = true;
      } else if (effect.type === "wait") this.#cool(effect.ms);
      else this.#cool(null);
    this.store.update((state) => ({
      ...state,
      refs: dropped ? new Map() : state.refs,
      access: result.state,
    }));
  }

  /** Abort the requests in flight, cancel the ref timers and empty the
   * queue and pool. The caller empties the refs in its store update. */
  #drop() {
    this.#abort.abort();
    this.#abort = new AbortController();
    for (const subscription of this.#timers.values()) subscription.unsubscribe();
    this.#timers.clear();
    this.#queue = [];
    this.#pool = { ...pageRefPoolMachine.initial, slots: this.concurrency };
  }

  /** Arm the cool timer for `ms`, replacing the last one, or cancel it with
   * null.
   * @param {number | null} ms */
  #cool(ms) {
    this.#cooling?.unsubscribe();
    this.#cooling = null;
    if (ms === null) return;
    const subscription = timer(ms, this.scheduler).subscribe(() => {
      this.#cooling = null;
      this.#access({ type: "cooled" });
    });
    if (!subscription.closed) this.#cooling = subscription;
  }

  /** Step the pool and start the requests it sends.
   * @param {PageRefPoolEvent} event */
  #dispatch(event) {
    const result = pageRefPoolMachine.step(this.#pool, event);
    this.#pool = result.state;
    for (const effect of result.effects) if (effect.type === "send") this.#send();
  }

  #send() {
    const next = this.#queue.shift();
    if (!next) return;
    const signal = this.#abort.signal;
    this.#fetch(next, signal).finally(() => {
      if (!signal.aborted) this.#dispatch({ type: "settled" });
    });
  }

  /**
   * @param {QueuedRefRequest} entry
   * @param {AbortSignal} signal
   */
  async #fetch({ key, target, file }, signal) {
    /** @type {PageRefEvent} */
    let event;
    try {
      const body = await this.get(refPath(target, file), { signal });
      if (signal.aborted) return;
      if (file === "meta") {
        const value =
          target.kind === "project" ? readProjectMeta(body, target.id) : readMeta(body, target.id);
        event = value === null ? { type: "failed" } : { type: "answered", value };
      } else {
        const value = readCard(body, target);
        event =
          value === undefined ? { type: "failed" } : { type: "answered", value: { card: value } };
      }
    } catch (error) {
      if (signal.aborted) return;
      const err =
        error && typeof error === "object"
          ? /** @type {{ status?: unknown; code?: unknown }} */ (error)
          : null;
      // getJson reports a 401 to the shell before it rejects, and the shell's
      // refusal holds the access and aborts this request (returned above).
      // Without that shell, this refusal holds it. Either way nothing
      // resolved under this session is kept, and nothing is asked until a
      // session answer.
      if (err?.status === 401) return this.refused();
      // Only the kind's own refusal is unavailable; another 404 (a proxy, a
      // missing route, the other kind's refusal) is a failure.
      event =
        err?.status === 404 && err?.code === REFUSED[target.kind]
          ? { type: "refused" }
          : { type: "failed" };
    }
    // A readable answer or the routes' 404: the server knew the session.
    if (event.type !== "failed") this.#access({ type: "answered" });
    this.#steps([[key, event]]);
  }

  /** Apply events to refs in one store update and run their timer effects;
   * returns each step's result.
   * @param {readonly (readonly [string, PageRefEvent])[]} pairs */
  #steps(pairs) {
    const current = this.store.snapshot();
    const refs = new Map(current.refs);
    const results = pairs.map(([key, event]) => {
      const result = pageRefMachine.step(refs.get(key) ?? IDLE_REF, event);
      if (!result.rejected) refs.set(key, result.state);
      for (const effect of result.effects)
        if (effect.type === "expire") this.#arm(key, "expired", effect.ms);
        else if (effect.type === "backoff") this.#arm(key, "retry", effect.ms);
      return result;
    });
    if (results.some((result) => !result.rejected))
      this.store.update((state) => ({ ...state, refs }));
    return results;
  }

  /** Feed `type` back to `key`'s ref after `ms`, replacing its last timer.
   * @param {string} key
   * @param {"expired" | "retry"} type
   * @param {number} ms */
  #arm(key, type, ms) {
    this.#timers.get(key)?.unsubscribe();
    const subscription = timer(ms, this.scheduler).subscribe(() => {
      this.#timers.delete(key);
      this.#steps([[key, { type }]]);
    });
    if (!subscription.closed) this.#timers.set(key, subscription);
  }
}
