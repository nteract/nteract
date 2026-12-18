// Go to's "Text in other Pages": search_pages for what the field holds
// (PagePicker.tsx).
//
// The library's body search does the asking: BodySearchLoader loads its
// chunk on the first query that would ask, and its machines
// (body-search-load-machine.ts, body-search-machine.ts) keep one request in
// flight, abort a superseded one and drop a late answer. This module adds
// the typing: `typed(text)` waits GO_TO_SEARCH_DELAY after the last change
// before it asks, and clearing the field clears the results at once.
import {
  Subject,
  asyncScheduler,
  distinctUntilChanged,
  map,
  of,
  switchMap,
  timer,
  type SchedulerLike,
  type Subscription,
} from "rxjs";
import { BodySearchLoader } from "./body-search-loader.ts";
import { normalizePagesQuery } from "../shared/routes.ts";

export type GoToTextSearchOptions = {
  /** The viewer's `tool` (request.ts). */
  call: import("./body-search-loader.ts").ToolCaller;
  /** The signed-in account, or null while unknown. */
  principal: string | null | undefined;
  memory?: Map<string, boolean>;
  load?: ConstructorParameters<typeof BodySearchLoader>[0]["load"];
  scheduler?: SchedulerLike;
};
export type GoToTextResult = import("./body-search.ts").BodySearchResult;
export type GoToTextView = { results: GoToTextResult[]; stale: boolean };

/** How long the field rests before search_pages is asked, in ms. */
export const GO_TO_SEARCH_DELAY = 200;

const NO_RESULTS: GoToTextView = Object.freeze({ results: [], stale: false });

export class GoToTextSearch {
  loader: BodySearchLoader;

  #typed = new Subject<string>();

  #scheduler: SchedulerLike;

  /** The text the search last took up, normalized. */
  #asked = "";

  constructor({
    call,
    principal,
    memory,
    load,
    scheduler = asyncScheduler,
  }: GoToTextSearchOptions) {
    this.loader = new BodySearchLoader({
      call,
      principal: principal || null,
      ...(memory ? { memory } : {}),
      ...(load ? { load } : {}),
    });
    this.#scheduler = scheduler;
  }
  /**
   * Ask while Go to is open. Returns the disconnect, for a React effect's
   * cleanup: it drops the text waiting to be asked, aborts the request in
   * flight and clears the results.
   */
  connect(): () => void {
    const disconnect = this.loader.connect();
    const asking: Subscription = this.#typed
      .pipe(
        map(normalizePagesQuery),
        distinctUntilChanged(),
        switchMap((query) =>
          query ? timer(GO_TO_SEARCH_DELAY, this.#scheduler).pipe(map(() => query)) : of(query),
        ),
      )
      .subscribe((query) => {
        this.#asked = query;
        this.loader.show({ query });
      });
    return () => {
      asking.unsubscribe();
      this.#asked = "";
      disconnect();
    };
  }
  /** Search for the account that is signed in now. */
  bind(principal: string | null | undefined): boolean {
    return this.loader.bind(principal);
  }
  /** The field's text changed. */
  typed(text: string): void {
    this.#typed.next(text);
  }
  /**
   * The Pages whose text matched, without Page `currentId`, whose matches Go
   * to lists itself. `stale` says the results answer older text than `text`,
   * what the field holds now: a search for it is waiting out the delay or on
   * its way.
   */
  view(currentId?: string | null, text = this.#asked): GoToTextView {
    const state = this.loader.search?.snapshot();
    const section = state && this.loader.module?.bodySearchView(state).section;
    if (!section) return NO_RESULTS;
    return {
      results: section.results.filter((result) => result.page_id !== currentId),
      stale: section.stale || normalizePagesQuery(text) !== this.#asked,
    };
  }
}
