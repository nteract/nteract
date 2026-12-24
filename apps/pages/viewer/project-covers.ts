// What each Project cover on /projects shows beyond list_projects' record:
// the Project's newest Pages, asked for when the cover nears the viewport.
//
// A listed Project carries no previews and no Page activity, and a Page count
// only when the account owns it. One `list_pages` request filtered to the
// Project answers all three for its cover. Each cover follows projectCoverTransition below, keyed by Project
// ID, in one Store per mounted index. Nothing outlives the mount.
//
// At most `concurrency` requests run at once; the rest wait in the order
// their covers came into view. A cover that failed asks again the next time
// it comes into view, and never on a timer.
import { Subject, catchError, from, map, mergeMap, of } from "rxjs";
import { HOME_COVER_PREVIEWS, laterActivity } from "./library-home.ts";
import { Store } from "./store.ts";

/** Pages one cover asks for: they count the Project up to this many. */
export const COVER_PAGES = 50;
/** Cover requests in flight at once. */
export const COVER_CONCURRENCY = 4;

export type ProjectCoverAnswer<Row> = { rows: Row[]; more: boolean };
export type ProjectCoverState<Row> =
  | { name: "idle" }
  | { name: "requested" }
  | ({ name: "shown" } & ProjectCoverAnswer<Row>)
  | { name: "failed" };
export type ProjectCoverEvent<Row> =
  | { type: "visible" }
  | ({ type: "answered" } & ProjectCoverAnswer<Row>)
  | { type: "failed" };

export const IDLE_COVER: ProjectCoverState<never> = { name: "idle" };

/**
 * The next state, or `state` itself when `event` changes nothing. `fetch`
 * says the transition starts a request.
 */
export function projectCoverTransition<Row>(
  state: ProjectCoverState<Row>,
  event: ProjectCoverEvent<Row>,
): { state: ProjectCoverState<Row>; fetch: boolean } {
  switch (event.type) {
    case "visible":
      return state.name === "idle" || state.name === "failed"
        ? { state: { name: "requested" }, fetch: true }
        : { state, fetch: false };
    case "answered":
      return state.name === "requested"
        ? { state: { name: "shown", rows: event.rows, more: event.more }, fetch: false }
        : { state, fetch: false };
    case "failed":
      return state.name === "requested"
        ? { state: { name: "failed" }, fetch: false }
        : { state, fetch: false };
  }
}

export type CoverObserver = {
  observe(target: Element): void;
  unobserve(target: Element): void;
  disconnect(): void;
};
export type CoverObserverFactory = (
  callback: (entries: readonly { target: Element; isIntersecting: boolean }[]) => void,
  options?: { rootMargin?: string },
) => CoverObserver;

export class ProjectCovers<Row> {
  readonly store = new Store<ReadonlyMap<string, ProjectCoverState<Row>>>(new Map());

  #fetch;
  #createObserver;
  #concurrency;
  #observer: CoverObserver | null = null;
  #targets = new Map<Element, string>();
  #wanted: Subject<string> | null = null;

  /**
   * `fetch(projectId, signal)` answers the Project's newest Pages and
   * whether it holds more. Without an observer every cover asks at once.
   */
  constructor({
    fetch,
    observer = globalThis.IntersectionObserver
      ? (callback, options) => new globalThis.IntersectionObserver(callback, options)
      : null,
    concurrency = COVER_CONCURRENCY,
  }: {
    fetch: (projectId: string, signal: AbortSignal) => Promise<ProjectCoverAnswer<Row>>;
    observer?: CoverObserverFactory | null;
    concurrency?: number;
  }) {
    this.#fetch = fetch;
    this.#createObserver = observer;
    this.#concurrency = concurrency;
  }

  /**
   * Start sending; returns the stop function (useConnected). Stopping aborts
   * the requests in flight. Their covers stay `requested` and go out again
   * under the next connection, as do covers that came into view before it.
   */
  connect(): () => void {
    const abort = new AbortController();
    const wanted = new Subject<string>();
    this.#wanted = wanted;
    const subscription = wanted
      .pipe(
        mergeMap(
          (id) =>
            from(this.#fetch(id, abort.signal)).pipe(
              map((answer): ProjectCoverEvent<Row> => ({ type: "answered", ...answer })),
              catchError(() => of<ProjectCoverEvent<Row>>({ type: "failed" })),
              map((event) => ({ id, event })),
            ),
          this.#concurrency,
        ),
      )
      .subscribe(({ id, event }) => {
        if (!abort.signal.aborted) this.#send(id, event);
      });
    for (const [id, state] of this.store.snapshot())
      if (state.name === "requested") wanted.next(id);
    this.#observer =
      this.#createObserver?.(
        (entries) => {
          for (const entry of entries) {
            const id = this.#targets.get(entry.target);
            if (id && entry.isIntersecting) this.#send(id, { type: "visible" });
          }
        },
        { rootMargin: "300px 0px" },
      ) ?? null;
    for (const [target, id] of this.#targets) this.#watch(target, id);
    return () => {
      abort.abort();
      subscription.unsubscribe();
      this.#observer?.disconnect();
      this.#observer = null;
      if (this.#wanted === wanted) this.#wanted = null;
    };
  }

  /** Ask for `projectId`'s cover once `element` nears the viewport. */
  observe(element: Element | null, projectId: string): (() => void) | undefined {
    if (!element) return undefined;
    this.#targets.set(element, projectId);
    this.#watch(element, projectId);
    return () => {
      this.#targets.delete(element);
      this.#observer?.unobserve(element);
    };
  }

  #watch(element: Element, projectId: string) {
    if (this.#observer) this.#observer.observe(element);
    else if (!this.#createObserver) this.#send(projectId, { type: "visible" });
  }

  #send(id: string, event: ProjectCoverEvent<Row>) {
    const current = this.store.snapshot().get(id) ?? (IDLE_COVER as ProjectCoverState<Row>);
    const { state, fetch } = projectCoverTransition(current, event);
    if (state === current) return;
    this.store.update((covers) => new Map(covers).set(id, state));
    if (fetch) this.#wanted?.next(id);
  }
}

type CoverRow = { activityAt?: string | null };
type Cover<Row> = {
  count: number;
  exact: boolean;
  activityAt: string | null;
  previews: Row[];
};

/**
 * `cover` with what its own request answered: its newest Pages, how many it
 * holds, and its last activity. Past one request's rows, an exact count the
 * cover already has stands. Until the answer, `cover` as it stands.
 */
export function answeredCover<Row extends CoverRow, C extends Cover<Row>>(
  cover: C,
  state: ProjectCoverState<Row> | undefined,
): C {
  if (state?.name !== "shown") return cover;
  const listed = state.more && cover.exact && cover.count >= state.rows.length;
  return {
    ...cover,
    count: listed ? cover.count : state.rows.length,
    exact: listed || !state.more,
    previews: state.rows.slice(0, HOME_COVER_PREVIEWS),
    activityAt: state.rows.reduce<string | null>(
      (latest, row) => laterActivity(latest, row.activityAt),
      cover.activityAt,
    ),
  };
}
