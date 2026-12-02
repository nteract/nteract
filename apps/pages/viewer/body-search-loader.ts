// Interprets body-search-load-machine.ts: the library's body search, loaded
// on the first listed query that would ask search_pages.
//
// This module is on the home route's critical path; everything else body
// search needs is in body-search-chunk.mjs. Library.tsx talks to
// BodySearchLoader as it would to a BodySearch (`connect`, `bind`, `show`),
// reads `store` for the load, and once it is ready draws from `search` (the
// loaded BodySearch) and `module` (the chunk's exports). Before that, there
// is no body search to show.
import { bodySearchLoadMachine } from "./body-search-load-machine.ts";
import { Store } from "./store.ts";
import { hasSearchableChar, normalizePagesQuery } from "../shared/routes.mjs";

export type BodySearchLoadParams = import("./body-search-load-machine.ts").BodySearchLoadParams;
export type BodySearchLoadState = import("./body-search-load-machine.ts").BodySearchLoadState;
export type BodySearchLoadEvent = import("./body-search-load-machine.ts").BodySearchLoadEvent;
export type ToolCaller = typeof import("./request.ts").tool;
export type BodySearchInstance = import("./body-search.ts").BodySearch;
export type BodySearchChunk = typeof import("./body-search-chunk.ts");

/**
 * What this tab knows about search_pages, by the principal it was learned
 * for: true once it answered that account, false once it refused as
 * unavailable, absent before either. The key is the account because an
 * answer is the account's own, so another account in the tab starts
 * unknown. One per tab, like the listing cache; every library mount reads
 * it, and an account remembered as false never loads the chunk.
 */
export const BODY_SEARCH_MEMORY: Map<string, boolean> = new Map();

/**
 * The body-search chunk: BodySearch, bodySearchView, BodySearchSection and
 * SEARCH_COVERAGE.
 */
export const loadBodySearchChunk = () => import("./body-search-chunk.ts");

export class BodySearchLoader {
  store: Store<BodySearchLoadState> = new Store(bodySearchLoadMachine.initial);

  #call: ToolCaller;

  #memory: Map<string, boolean>;

  #load: () => BodySearchChunk | PromiseLike<BodySearchChunk>;

  #principal: string | null;
  #connected = false;

  #module: BodySearchChunk | null = null;

  #search: BodySearchInstance | null = null;

  #disconnectSearch: (() => void) | null = null;
  /**
   * - call, memory, principal: as BodySearch takes them, handed to it once
   *   the chunk is in.
   * - load(): imports the chunk (default loadBodySearchChunk). It runs once
   *   per load attempt; a rejection or throw leaves the library without body
   *   search until the next listed query.
   */
  constructor({
    call,
    memory = BODY_SEARCH_MEMORY,
    principal = null,
    load = loadBodySearchChunk,
  }: {
    call: ToolCaller;
    memory?: Map<string, boolean>;
    principal?: string | null;
    load?: () => BodySearchChunk | PromiseLike<BodySearchChunk>;
  }) {
    this.#call = call;
    this.#memory = memory;
    this.#load = load;
    this.#principal = principal || null;
  }
  /** The chunk's exports once the state is `ready`, otherwise null. */
  get module() {
    return this.#module;
  }
  /** The loaded BodySearch once the state is `ready`, otherwise null. */
  get search() {
    return this.#search;
  }
  /**
   * Listen while connected. Returns the disconnect, for a React effect's
   *  cleanup: it disconnects the loaded BodySearch, or drops the request a
   *  load in flight would hand it.
   */
  connect(): () => void {
    this.#connected = true;
    if (this.#search) this.#disconnectSearch = this.#search.connect();
    return () => {
      this.#connected = false;
      if (this.#search) {
        const disconnect = this.#disconnectSearch;
        this.#disconnectSearch = null;
        disconnect?.();
      } else this.#dispatch({ type: "disconnect" });
    };
  }
  /**
   * Search for the account the library shows now.
   */
  bind(principal: string | null | undefined): boolean {
    const next = principal || null;
    if (next === this.#principal) return false;
    this.#principal = next;
    if (this.#search) return this.#search.bind(next);
    const current = this.store.snapshot();
    if ("params" in current && current.params)
      this.#dispatch({ type: "bind", asks: this.#asks(current.params) });
    return true;
  }
  /**
   * Search for what library request `params` lists, once the chunk is in.
   */
  show(params: BodySearchLoadParams): boolean {
    if (!this.#connected) return false;
    if (this.#search) return this.#search.show(params);
    return this.#dispatch({ type: "list", params, asks: this.#asks(params) });
  }
  /**
   * Whether `params` would ask search_pages for the bound account.
   *  Requires at least one searchable letter or digit so punctuation-only
   *  queries (e.g. a lone opening quote) don't load the chunk or trigger an
   *  empty-query "newest Pages" listing under "In the text".
   */
  #asks(params: BodySearchLoadParams): boolean {
    const principal = this.#principal;
    const query = normalizePagesQuery(params.query);
    return (
      !!principal &&
      this.#memory.get(principal) !== false &&
      query !== "" &&
      hasSearchableChar(query)
    );
  }

  #dispatch(event: BodySearchLoadEvent): boolean {
    const result = bodySearchLoadMachine.step(this.store.snapshot(), event);
    if (result.rejected) return false;
    this.store.update(() => result.state);
    for (const effect of result.effects) {
      if (effect.type === "import") this.#import();
      else if (effect.type === "begin") {
        if (this.#connected && this.#search) this.#disconnectSearch = this.#search.connect();
        if (effect.params && this.#search) this.#search.show(effect.params);
      } else {
        const unknownEffect = effect as { type?: unknown };
        throw new Error(`unknown effect ${unknownEffect.type}`);
      }
    }
    return true;
  }
  #import() {
    const loading: Promise<BodySearchChunk> = new Promise((resolve) => resolve(this.#load()));
    loading
      .then((module) => {
        this.#search = new module.BodySearch({
          call: this.#call,
          memory: this.#memory,
          principal: this.#principal,
        });
        this.#module = module;
      })
      .then(
        () => this.#dispatch({ type: "loaded" }),
        () => this.#dispatch({ type: "failed" }),
      );
  }
}
