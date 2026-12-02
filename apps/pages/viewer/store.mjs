// @ts-check
// One authoritative value with deduplicated projections.
//
// Streams read `select(project, equals)`; React reads `useStore`. Both emit
// the current value synchronously, then only when the projection changes.
// Pass a named comparator as `equals` when `project` allocates.

import { useCallback } from "react";
import { BehaviorSubject, distinctUntilChanged, map } from "rxjs";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/with-selector";

/** @template T */
export class Store {
  /** @type {BehaviorSubject<T>} */
  #subject;
  /** @type {T} */
  #current;
  /** @type {T[]} */
  #pending = [];
  #emitting = false;
  /** @type {import("rxjs").Observable<T>} */
  state$;

  /** @param {T} initial */
  constructor(initial) {
    this.#current = initial;
    this.#subject = new BehaviorSubject(initial);
    this.state$ = this.#subject.asObservable();
  }

  /** The latest value, including one a subscriber is still being told about.
   * @returns {T} */
  snapshot() {
    return this.#current;
  }

  /** Replace the value with `fn(current)`. Returning `current` emits nothing.
   * An update made while subscribers are being notified waits until they have
   * all seen the earlier value, so every subscriber sees values in order.
   * @param {(current: T) => T} fn
   * @returns {T} */
  update(fn) {
    const next = fn(this.#current);
    if (Object.is(next, this.#current)) return next;
    this.#current = next;
    this.#pending.push(next);
    if (this.#emitting) return next;
    this.#emitting = true;
    try {
      while (this.#pending.length > 0) this.#subject.next(/** @type {T} */ (this.#pending.shift()));
    } finally {
      this.#emitting = false;
    }
    return next;
  }

  /**
   * @template U
   * @param {(value: T) => U} project
   * @param {(previous: U, current: U) => boolean} [equals]
   * @returns {import("rxjs").Observable<U>}
   */
  select(project, equals = Object.is) {
    return this.#subject.pipe(map(project), distinctUntilChanged(equals));
  }
}

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
const identity = (value) => value;

/**
 * @template T
 * @typedef {{ state$: import("rxjs").Observable<T>; snapshot(): T }} ReadableStore
 */

/** Read `project(store.snapshot())` in a component. React's selector hook
 * memoizes on the store, `project` and `equals`, and compares against the last
 * committed value, so an inline `project` keeps its result's identity while
 * `equals` holds and an abandoned render can't leak into the next one.
 * @template T
 * @template [U=T]
 * @param {ReadableStore<T>} store
 * @param {(value: T) => U} [project]
 * @param {(previous: U, current: U) => boolean} [equals]
 * @returns {U} */
export function useStore(
  store,
  project = /** @type {(value: T) => U} */ (identity),
  equals = Object.is,
) {
  const subscribe = useCallback(
    /** @param {() => void} onChange */
    (onChange) => {
      const subscription = store.state$.subscribe(onChange);
      return () => subscription.unsubscribe();
    },
    [store],
  );
  const getSnapshot = useCallback(() => store.snapshot(), [store]);
  return useSyncExternalStoreWithSelector(subscribe, getSnapshot, getSnapshot, project, equals);
}
