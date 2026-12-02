// @ts-check
/**
 * The Page sessions this tab owns, in one Store.
 *
 * `current` is the installed session. `owned` lists every session that still
 * holds a replica: the installed one (`held: true`) and any being left
 * (`held: false`) until its backend is released. The reload gate reads this
 * store and each owned session's phase, so no caller registers sessions with
 * it. `generation` counts navigations; an open that started under an earlier
 * generation is stale and closes instead of installing.
 */
import { filter, take } from "rxjs";
import { Store } from "./store.mjs";

/**
 * @typedef {{ name: string; archived?: boolean; held?: boolean }} SessionPhaseSnapshot
 * @typedef {{
 *   pageId?: string;
 *   identity?: { principal?: string } | null;
 *   alive?: boolean;
 *   phase$?: { state$: import("rxjs").Observable<SessionPhaseSnapshot> };
 *   publishPresence?: (presence: null) => void;
 *   leave: () => unknown;
 *   restore?: () => unknown;
 *   close: () => unknown;
 *   closeSettled?: () => Promise<unknown>;
 *   reloadForAccess: () => Promise<HostedSession>;
 * }} HostedSession
 * @typedef {{ session: HostedSession; held: boolean }} OwnedSessionEntry
 * @typedef {{ current: HostedSession | null; owned: OwnedSessionEntry[]; generation: number }} SessionHostState
 * @typedef {{ abort: () => void }} AbortableRequest
 */

/** @param {HostedSession} session */
const keyOf = (session) => `${session.identity?.principal}:${session.pageId}`;

/** Settles once a session's whole close has, whatever its outcome.
 * @param {HostedSession} session */
const closeSettled = (session) => session.closeSettled?.().catch(() => {});
// The release has started: the checkpoint settled, or a retired copy's
// archive write settled, whatever its result. A failed capture holds its
// backend until the session is left.
/** @param {SessionPhaseSnapshot} phase */
const releasing = (phase) =>
  (phase.name === "closed" && !phase.archived) ||
  phase.name === "retired" ||
  (phase.name === "retireFailed" && !phase.held);

export class SessionHost {
  /** @type {Store<SessionHostState>} */
  store = new Store(/** @type {SessionHostState} */ ({ current: null, owned: [], generation: 0 }));
  /** @type {AbortableRequest | null} */
  #request = null;
  /** @type {Map<string, Promise<void>>} */
  #closing = new Map();
  /** @type {HostedSession | null} */
  #reloading = null;
  /** @type {WeakSet<HostedSession>} */
  #watched = new WeakSet();

  get current() {
    return this.store.snapshot().current;
  }
  get generation() {
    return this.store.snapshot().generation;
  }
  /** @param {number} generation */
  isCurrent(generation) {
    return generation === this.generation;
  }

  /** Start a navigation: abort the previous opening request and make any
   * open still in flight stale. `request` is this navigation's own.
   * @param {AbortableRequest | null} [request]
   * @returns {number} */
  navigate(request = null) {
    this.#request?.abort();
    this.#request = request;
    const generation = this.generation + 1;
    this.store.update((state) => ({ ...state, generation }));
    return generation;
  }
  /** @param {AbortableRequest | null} request */
  finishRequest(request) {
    if (this.#request === request) this.#request = null;
  }

  /** Install a session opened under `generation` for `principal`. Returns
   * false when the navigation or account moved on; the caller closes it.
   * @param {HostedSession} session
   * @param {number} generation
   * @param {string | undefined} principal
   * @returns {boolean} */
  install(session, generation, principal) {
    if (generation !== this.generation || session.identity?.principal !== principal) return false;
    this.store.update((state) => ({
      ...state,
      current: session,
      owned: [...state.owned.filter((entry) => entry.session !== session), { session, held: true }],
    }));
    this.#watch(session);
    return true;
  }

  /** Forget the installed session without leaving it; the caller leaves it. */
  detach() {
    const session = this.current;
    if (session) this.store.update((state) => ({ ...state, current: null }));
    return session;
  }

  /** Leave the installed session through its drain. `restore` says the owner
   * restored its previewed Page.
   * @param {{ restore?: boolean; onError?: (error: unknown) => void }} [options]
   * @returns {Promise<void> | undefined} */
  release({ restore = false, onError } = {}) {
    const session = this.detach();
    if (!session) return undefined;
    return this.leave(session, {
      onError,
      leaving: restore ? (left) => left.restore?.() ?? left.leave() : undefined,
    });
  }

  /** Leave a session through its drain, and track the close by Page until
   * the backend is released. The returned promise never rejects; `onError`
   * hears a failed close.
   * @param {HostedSession} session
   * @param {{ leaving?: (left: HostedSession) => unknown; onError?: (error: unknown) => void }} [options]
   * @returns {Promise<void>} */
  leave(session, { leaving = (left) => left.leave(), onError } = {}) {
    session.publishPresence?.(null);
    this.#own(session, false);
    const key = keyOf(session);
    /** @type {Promise<unknown>} */
    let left;
    try {
      left = Promise.resolve(leaving(session));
    } catch (error) {
      left = Promise.reject(error);
    }
    const closing = Promise.allSettled([left])
      .then(async ([result]) => {
        if (result.status === "rejected") onError?.(result.reason);
        // The close can grow after `leaving` answered; wait for all of it.
        await closeSettled(session);
      })
      .finally(() => {
        if (this.#closing.get(key) === closing) this.#closing.delete(key);
        this.#drop(session);
      });
    this.#closing.set(key, closing);
    return closing;
  }

  /** Close a session at once, without the drain (sign-out, unmount). It is
   * tracked like any leave, so Reload waits for its checkpoint and keeps a
   * record if its edits never reached the server.
   * @param {HostedSession | null | undefined} session
   * @param {{ onError?: (error: unknown) => void }} [options]
   * @returns {Promise<void>} */
  close(session, { onError } = {}) {
    if (!session) return Promise.resolve();
    return this.leave(session, { onError, leaving: (left) => left.close() });
  }

  /** The close of a Page this tab is leaving, if any. A quick Back waits for
   * it before opening the same Page again.
   * @param {string | undefined} principal
   * @param {string} pageId */
  closingFor(principal, pageId) {
    return this.#closing.get(`${principal}:${pageId}`);
  }
  closingPages() {
    return [...this.#closing.values()];
  }

  /** Reload the installed session for its changed grant: archive and release
   * it, open the replacement, and install that. A failed archive returns the
   * session to the held set so its unsent edits keep blocking Reload. A failed
   * open leaves the archived session installed, so Reload current Page can
   * retry the open without archiving again.
   * @param {HostedSession | null | undefined} previous
   * @param {{ install: (next: HostedSession, generation: number) => unknown; onError?: (error: unknown) => void }} options */
  async reloadAccess(previous, { install, onError }) {
    if (!previous || this.current !== previous || this.#reloading === previous) return;
    this.#reloading = previous;
    const generation = this.navigate();
    if (previous.alive) this.#own(previous, false);
    try {
      const next = await previous.reloadForAccess();
      await install(next, generation);
    } catch (error) {
      if (this.current === previous) onError?.(error);
    } finally {
      if (this.#reloading === previous) this.#reloading = null;
      if (previous.alive) this.#own(previous, true);
      else this.#drop(previous);
    }
  }

  /**
   * @param {HostedSession} session
   * @param {boolean} held
   */
  #own(session, held) {
    this.store.update((state) => {
      const entry = state.owned.find((item) => item.session === session);
      if (entry?.held === held) return state;
      return {
        ...state,
        owned: entry
          ? state.owned.map((item) => (item === entry ? { session, held } : item))
          : [...state.owned, { session, held }],
      };
    });
    this.#watch(session);
  }

  /** @param {HostedSession} session */
  #drop(session) {
    this.store.update((state) =>
      state.owned.some((entry) => entry.session === session)
        ? { ...state, owned: state.owned.filter((entry) => entry.session !== session) }
        : state,
    );
  }

  /** A held session can close on its own: deletion, sign-out, unmount. Drop
   * it once its backend is released. A deleted session first forgets its
   * local copy and only then starts closing, so `deleted` alone is not
   * released. An access reload drops its own.
   * @param {HostedSession} session */
  #watch(session) {
    if (this.#watched.has(session) || !session.phase$) return;
    this.#watched.add(session);
    session.phase$.state$.pipe(filter(releasing), take(1)).subscribe(() => {
      // Read the close after the transition's effects have started it.
      void Promise.resolve()
        .then(() => closeSettled(session))
        .then(() => this.#drop(session));
    });
  }
}
