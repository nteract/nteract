// @ts-check
/**
 * The signed-in account's Projects (list_projects' first page), shared by the
 * shell: the library's Project filter and Project labels, the Browse picker,
 * Move to… and the first page of /projects all read one request. A request
 * made while another for the same account is in flight joins it.
 *
 * States:
 * - idle: nothing known.
 * - loading: the first request for `principal` is in flight under `key`.
 * - ready: `principal`'s Projects are in the store. `verified` says the
 *   answer named `principal`; an answer that named no account isn't.
 * - refreshing: a later request for `principal` is in flight under `key`;
 *   the Projects already listed stay, with their `verified`.
 *
 * Events:
 * - request: list `principal`'s Projects. One in flight for the same account
 *   answers it (rejected as joined) unless `fresh` asks for a new one, as
 *   after a create or move this tab made. Another account starts over.
 * - loaded / failed: the request for `key` settled; `loaded` says whether
 *   the answer was `verified`. A key that no longer matches belongs to a
 *   superseded request. A failed first request knows nothing; a failed
 *   refresh keeps what was listed only when it was verified.
 * - reset: another account signed in, or none did.
 *
 * Effects: `fetch` asks list_projects under `key`; `show` puts that answer's
 * Projects in the store for the state's account; `clear` empties the store.
 *
 * list_projects names the `principal` that answered. An answer for any other
 * account than the request's (another window signed in) settles as `failed`,
 * so it never shows as this account's Projects, and `onOtherAccount` asks the
 * shell to recheck who is signed in, as the library and the Browse picker do
 * for a list_pages answer. An answer that names no
 * account (an older API, during a deploy) shows, as the library listing shows
 * such a page, but it is never authoritative past its own request: the next
 * request replaces it, and if that request fails the unverified Projects go
 * rather than stay. The listing cache (listing-cache.mjs) applies the same
 * rule by never storing a page that names no account.
 */
import { defineMachine, reject } from "../shared/machine.mjs";
import { Store } from "./store.mjs";
import { PROJECTS_PER_REQUEST } from "./listing.mjs";

/**
 * @typedef {(
 *   | { name: "idle" }
 *   | { name: "loading"; principal: string; key: string }
 *   | { name: "ready"; principal: string; verified: boolean }
 *   | { name: "refreshing"; principal: string; key: string; verified: boolean }
 * )} ProjectListState
 * @typedef {(
 *   | { type: "request"; principal: string; key: string; fresh: boolean }
 *   | { type: "loaded"; key: string; verified: boolean }
 *   | { type: "failed"; key: string }
 *   | { type: "reset" }
 * )} ProjectListEvent
 * @typedef {(
 *   | { type: "fetch"; key: string }
 *   | { type: "show"; key: string }
 *   | { type: "clear" }
 * )} ProjectListEffect
 * @typedef {{ principal?: string; projects?: readonly Record<string, unknown>[]; [key: string]: unknown }} ProjectListAnswer
 * @typedef {Readonly<{
 *   principal: string | null;
 *   projects: readonly Record<string, unknown>[];
 *   ready: boolean;
 * }>} ProjectListSnapshot
 */

/**
 * @param {boolean} condition
 * @param {string} message
 */
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
/** @param {unknown} value */
const text = (value) => typeof value === "string" && value !== "";
/**
 * @param {string} head
 * @param {readonly string[]} keys
 */
const shape = (head, keys) => /** @param {Record<string, unknown>} value */ (value) => {
  for (const key of Object.keys(value))
    check(key === head || keys.includes(key), `unexpected field ${key}`);
  if (keys.includes("verified"))
    check(typeof value.verified === "boolean", "verified is a boolean");
  if (keys.includes("principal")) check(text(value.principal), "principal is required");
  if (keys.includes("key")) check(text(value.key), "key is required");
  if (keys.includes("fresh")) check(typeof value.fresh === "boolean", "fresh is a boolean");
};
/** @param {...string} keys */
const state = (...keys) => shape("name", keys);
/** @param {...string} keys */
const event = (...keys) => shape("type", keys);

export const projectListSpec = Object.freeze({
  name: "project-list",
  states: ["idle", "loading", "ready", "refreshing"],
  events: ["request", "loaded", "failed", "reset"],
  cases: {
    "loading/request": ["join", "fresh", "account"],
    "refreshing/request": ["join", "fresh", "account"],
    "ready/request": ["same", "account"],
    "loading/loaded": ["current", "stale"],
    "loading/failed": ["current", "stale"],
    "refreshing/loaded": ["current", "stale"],
    "refreshing/failed": ["kept", "dropped", "stale"],
  },
  validate: {
    states: {
      idle: state(),
      loading: state("principal", "key"),
      ready: state("principal", "verified"),
      refreshing: state("principal", "key", "verified"),
    },
    events: {
      request: event("principal", "key", "fresh"),
      loaded: event("key", "verified"),
      failed: event("key"),
      reset: event(),
    },
    effects: { fetch: event("key"), show: event("key"), clear: event() },
  },
});

export const REJECT = Object.freeze({
  joined: "A request for this account is already in flight",
  idle: "No request is in flight",
  stale: "A newer request superseded this one",
});

/**
 * @param {ProjectListState} current
 * @returns {current is Extract<ProjectListState, { name: "loading" | "refreshing" }>}
 */
const inFlight = (current) => current.name === "loading" || current.name === "refreshing";

/**
 * @param {ProjectListState} current
 * @param {ProjectListEvent} input
 * @returns {import("../shared/machine.mjs").TransitionResult<ProjectListState, ProjectListEffect>}
 */
function transition(current, input) {
  if (input.type === "reset") return { state: { name: "idle" }, effects: [{ type: "clear" }] };
  if (input.type === "request") {
    if (current.name !== "idle" && current.principal === input.principal) {
      if (inFlight(current) && !input.fresh) return reject(current, REJECT.joined);
      /** @type {ProjectListState} */
      const next =
        current.name === "loading"
          ? { name: "loading", principal: input.principal, key: input.key }
          : {
              name: "refreshing",
              principal: input.principal,
              key: input.key,
              verified: current.verified,
            };
      return { state: next, effects: [{ type: "fetch", key: input.key }] };
    }
    /** @type {ProjectListEffect[]} */
    const effects =
      current.name === "idle"
        ? [{ type: "fetch", key: input.key }]
        : [{ type: "clear" }, { type: "fetch", key: input.key }];
    return {
      state: { name: "loading", principal: input.principal, key: input.key },
      effects,
    };
  }
  if (!inFlight(current)) return reject(current, REJECT.idle);
  if (input.key !== current.key) return reject(current, REJECT.stale);
  if (input.type === "loaded")
    return {
      state: { name: "ready", principal: current.principal, verified: input.verified },
      effects: [{ type: "show", key: input.key }],
    };
  if (current.name === "refreshing" && current.verified)
    return { state: { name: "ready", principal: current.principal, verified: true }, effects: [] };
  return {
    state: { name: "idle" },
    effects: current.name === "refreshing" ? [{ type: "clear" }] : [],
  };
}

export const projectListMachine = defineMachine({
  ...projectListSpec,
  initial: /** @type {ProjectListState} */ ({ name: "idle" }),
  transition,
});

/** @type {ProjectListSnapshot} */
const EMPTY = Object.freeze({ principal: null, projects: Object.freeze([]), ready: false });

/** Runs the machine against `call` (request.mjs `tool`). The store holds
 * `{ principal, projects, ready }`; `ready` is false until `principal`'s
 * first answer. `onOtherAccount()` hears the current request answered for
 * another account; a superseded one's answer says nothing. */
export class ProjectList {
  /** @type {Store<ProjectListSnapshot>} */
  store = new Store(EMPTY);
  /** @type {ProjectListState} */
  #state = projectListMachine.initial;
  /** @type {(operation: string, args?: Record<string, unknown>) => Promise<ProjectListAnswer> | ProjectListAnswer} */
  #call;
  /** @type {() => string} */
  #newKey;
  /** @type {() => void} */
  #onOtherAccount;
  // The request the machine's state names: { key, promise }.
  /** @type {{ key: string; promise: Promise<ProjectListAnswer> } | null} */
  #flight = null;
  /** @type {ProjectListAnswer | null} */
  #answer = null;
  /**
   * @param {{
   *   call: (operation: string, args?: Record<string, unknown>) => Promise<ProjectListAnswer> | ProjectListAnswer;
   *   newKey?: () => string;
   *   onOtherAccount?: () => void;
   * }} options
   */
  constructor({ call, newKey = () => crypto.randomUUID(), onOtherAccount = () => {} }) {
    this.#call = call;
    this.#newKey = newKey;
    this.#onOtherAccount = onOtherAccount;
  }
  /** @returns {ProjectListState} */
  get state() {
    return this.#state;
  }
  /** `principal`'s list_projects answer: the request in flight for that
   * account, or a new one. `fresh` asks again even when one is in flight.
   * @param {string | null | undefined} principal
   * @param {{ fresh?: boolean }} [options]
   * @returns {Promise<ProjectListAnswer>} */
  request(principal, { fresh = false } = {}) {
    if (!principal) return Promise.reject(new Error("Sign in to list Projects"));
    this.#dispatch({ type: "request", principal, key: this.#newKey(), fresh });
    if (!this.#flight) return Promise.reject(new Error("No request is in flight"));
    return this.#flight.promise;
  }
  /** Forget the account's Projects: another account signed in, or none. */
  reset() {
    this.#dispatch({ type: "reset" });
  }
  /** @param {ProjectListEvent} input */
  #dispatch(input) {
    const result = projectListMachine.step(this.#state, input);
    if (result.rejected) return false;
    this.#state = result.state;
    for (const effect of result.effects) this.#run(effect);
    return true;
  }
  /** @param {ProjectListEffect} effect */
  #run(effect) {
    switch (effect.type) {
      case "clear":
        this.#flight = null;
        this.store.update(() => EMPTY);
        return;
      case "show": {
        const projects = Array.isArray(this.#answer?.projects) ? this.#answer.projects : [];
        this.#answer = null;
        const principal = this.#state.name === "idle" ? null : this.#state.principal;
        this.store.update(() => ({ principal, projects, ready: true }));
        return;
      }
      case "fetch": {
        const { key } = effect;
        /** @type {Promise<ProjectListAnswer>} */
        let promise;
        try {
          promise = Promise.resolve(this.#call("list_projects", { limit: PROJECTS_PER_REQUEST }));
        } catch (error) {
          promise = Promise.reject(error);
        }
        this.#flight = { key, promise };
        promise.then(
          (answer) => {
            const currentPrincipal = this.#state.name === "idle" ? null : this.#state.principal;
            if (answer?.principal && answer.principal !== currentPrincipal) {
              if (this.#dispatch({ type: "failed", key })) this.#onOtherAccount();
              return;
            }
            this.#answer = answer;
            const verified = answer?.principal === currentPrincipal;
            if (!this.#dispatch({ type: "loaded", key, verified })) this.#answer = null;
          },
          () => this.#dispatch({ type: "failed", key }),
        );
        return;
      }
    }
    const unknownEffect = /** @type {{ type?: unknown }} */ (effect);
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }
}
