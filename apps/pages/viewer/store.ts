// One authoritative value with deduplicated projections.
//
// Streams read `select(project, equals)`; React reads `useStore`. Both emit
// the current value synchronously, then only when the projection changes.
// Pass a named comparator as `equals` when `project` allocates.

import { useCallback } from "react";
import { BehaviorSubject, distinctUntilChanged, map } from "rxjs";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/with-selector";

export class Store<T> {
  #subject: BehaviorSubject<T>;

  #current: T;

  #pending: T[] = [];
  #emitting = false;

  state$: import("rxjs").Observable<T>;

  constructor(initial: T) {
    this.#current = initial;
    this.#subject = new BehaviorSubject(initial);
    this.state$ = this.#subject.asObservable();
  }

  /**
   * The latest value, including one a subscriber is still being told about.
   */
  snapshot(): T {
    return this.#current;
  }

  /**
   * Replace the value with `fn(current)`. Returning `current` emits nothing.
   *  An update made while subscribers are being notified waits until they have
   *  all seen the earlier value, so every subscriber sees values in order.
   */
  update(fn: (current: T) => T): T {
    const next = fn(this.#current);
    if (Object.is(next, this.#current)) return next;
    this.#current = next;
    this.#pending.push(next);
    if (this.#emitting) return next;
    this.#emitting = true;
    try {
      while (this.#pending.length > 0) this.#subject.next(this.#pending.shift() as T);
    } finally {
      this.#emitting = false;
    }
    return next;
  }

  select<U>(
    project: (value: T) => U,
    equals: (previous: U, current: U) => boolean = Object.is,
  ): import("rxjs").Observable<U> {
    return this.#subject.pipe(map(project), distinctUntilChanged(equals));
  }
}

const identity = <T>(value: T): T => value;

export type ReadableStore<T> = { state$: import("rxjs").Observable<T>; snapshot(): T };

/**
 * Read `project(store.snapshot())` in a component. React's selector hook
 * memoizes on the store, `project` and `equals`, and compares against the last
 * committed value, so an inline `project` keeps its result's identity while
 * `equals` holds and an abandoned render can't leak into the next one.
 */
export function useStore<T, U = T>(
  store: ReadableStore<T>,
  project: (value: T) => U = identity as (value: T) => U,
  equals: (previous: U, current: U) => boolean = Object.is,
): U {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const subscription = store.state$.subscribe(onChange);
      return () => subscription.unsubscribe();
    },
    [store],
  );
  const getSnapshot = useCallback(() => store.snapshot(), [store]);
  return useSyncExternalStoreWithSelector(subscribe, getSnapshot, getSnapshot, project, equals);
}
