// Interprets listing-machine.ts for the Pages library and /projects, and
// projects their rows.
//
// The store holds the machine state and the rows on screen. A page of rows
// reaches the store only through the machine's `show` effect (or `paint`, for
// rows remembered from earlier in this tab), so a superseded request can't
// overwrite a newer one.
//
// The library's default view also paints from the device cache
// (library-device-cache.ts) when its record lands before the first page;
// the machine's `read` and `recall` effects run that, keyed like a request,
// so a late, superseded or abandoned read never reaches the store.
//
// A listing does nothing while disconnected: React connects it on mount and
// disconnects it on unmount. Disconnecting abandons every request in flight,
// so a reply that lands after the screen is gone, or after the account
// changed, never reaches the store, the banner or `onShown`. Whatever a reply
// says besides its rows (list_pages' `quota` and `principal`) is handed on
// from the same `show` effect, so it follows the same rule.
import { Subject, asyncScheduler, debounceTime } from "rxjs";
import { failureMessage } from "./alerts.ts";
import { isUnansweredFailure } from "./request.ts";
import { listingMachine, PROJECT_NOT_FOUND } from "./listing-machine.ts";
import { Store } from "./store.ts";
import { matchingPages } from "./page-list.ts";
import { tableTitle } from "./projects.ts";
import {
  LIBRARY_DEFAULTS,
  libraryRequest,
  normalizePagesQuery,
  pageLinkPath,
  pageTitleSlug,
  projectListingPath,
  unlistedCopyShows,
} from "../shared/routes.ts";

export type SchedulerLike = import("rxjs").SchedulerLike;
export type ListingParams = import("./listing-machine.ts").ListingParams;
export type ListingState = import("./listing-machine.ts").ListingState;
export type ListingEvent = import("./listing-machine.ts").ListingEvent;
export type ListingEffect = import("./listing-machine.ts").ListingEffect;
export type LibraryViewInput = import("../shared/routes.ts").LibraryViewInput;
export type PageListingLike = import("../shared/routes.ts").PageListingLike;
type ProjectTable = import("./projects.ts").ProjectTable;
export type ListingPageItem = {
  page_id: string;
  title?: string | null;
  updated_at?: string | null;
  content_updated_at?: string | null;
  project_id?: string | null;
  shared?: boolean;
  held?: boolean;
  pending?: boolean;
  registered?: boolean;
  owned?: boolean;
  tables?: readonly ProjectTable[];
  [key: string]: unknown;
};
export type ListingProjectItem = {
  project_id: string;
  title?: string | null;
  description?: string | null;
  [key: string]: unknown;
};
export type ListingToolResult = {
  next_cursor?: unknown;
  pages?: ListingPageItem[];
  projects?: ListingProjectItem[];
  cards?: Record<string, unknown> | null;
  principal?: string | null;
  quota?: unknown;
  [key: string]: unknown;
};
export type ListingToolCall = (
  name: string,
  args: Record<string, unknown>,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

export type ListingFetchResult<T = unknown> = {
  items?: readonly T[] | unknown;
  cursor?: unknown;
  principal?: unknown;
  quota?: unknown;
  /** list_pages' `loose_count`: the account's Pages in no Project. */
  looseCount?: unknown;
  cards?: Record<string, unknown> | null;
};

export type ListingStoredAnswer<T> = {
  items: readonly T[];
  principal: string | null;
  quota: unknown;
  looseCount?: number;
  cards?: Record<string, unknown>;
  revision: number | undefined;
  firstItems?: readonly T[];
  pageCount?: number;
};

type RecalledHome = Pick<
  import("./library-device-cache.ts").ReadDeviceRecord,
  "projects" | "looseCount"
>;
export type ListingRecalledRecord<T> = RecalledHome & {
  rows: readonly T[];
  cards?: unknown;
};

export type ListingSnapshot<T> = {
  recalled?: RecalledHome;
  state: ListingState;
  items: readonly T[];
};

export type ListingCacheLike<T> = {
  read: (params: ListingParams) => readonly T[] | null | undefined;
  write: (
    params: ListingParams | undefined,
    items: readonly T[],
    principal: string | null,
    revision: number | undefined,
    cards?: Record<string, unknown>,
    looseCount?: number,
  ) => void;
  revision?: () => number;
  deviceView?: (params: ListingParams) => boolean;
  device?: { read: () => Promise<unknown> } | null;
};

export type ListingOptions<T> = {
  fetch: (request: {
    params: ListingParams;
    cursor: string | null;
    signal: AbortSignal;
  }) => ListingFetchResult<T> | Promise<ListingFetchResult<T>>;
  report?: (message: string) => void;
  idOf: (item: T) => string;
  cache?: ListingCacheLike<T> | null;
  onShown?: (info: {
    items: readonly T[];
    principal: string | null;
    quota: unknown;
    looseCount?: number;
    cards?: Record<string, unknown>;
    append: boolean;
  }) => void;
  onRecalled?: (record: ListingRecalledRecord<T>) => void;
};

/** Rows per list_pages request in the library. */
export const PAGES_PER_REQUEST = 50;
/** list_projects' largest page. */
export const PROJECTS_PER_REQUEST = 100;
/** How long typing pauses before a search runs. */
export const SEARCH_DEBOUNCE_MS = 250;
export { PROJECT_NOT_FOUND };

const EMPTY: Readonly<{ state: ListingState; items: readonly never[] }> = Object.freeze({
  state: listingMachine.initial,
  items: Object.freeze([]),
});
const DEFAULT_PARAMS = libraryRequest(LIBRARY_DEFAULTS);

/**
 * Appended rows keep the first occurrence of each id: an edit during
 * pagination can move a row onto the next page.
 */
export function appendRows<T>(
  items: readonly T[],
  next: readonly T[],
  idOf: (item: T) => string,
): readonly T[] {
  const seen = new Set(items.map(idOf));
  const added = next.filter((item) => {
    const id = idOf(item);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return added.length ? [...items, ...added] : items;
}

export class Listing<T = Record<string, unknown>> {
  store: Store<ListingSnapshot<T>> = new Store(EMPTY as ListingSnapshot<T>);

  #fetch: ListingOptions<T>["fetch"];

  #report: (message: string) => void;

  #idOf: (item: T) => string;

  #cache: ListingCacheLike<T> | null;

  #onShown: (info: {
    items: readonly T[];
    principal: string | null;
    quota: unknown;
    looseCount?: number;
    cards?: Record<string, unknown>;
    append: boolean;
  }) => void;

  #onRecalled: (record: ListingRecalledRecord<T>) => void;

  #newKey: () => string;

  #results: Map<string, ListingStoredAnswer<T>> = new Map();
  /**
   * Device records read for a request, by key, until `recall` paints them.
   */
  #recalled: Map<string, ListingRecalledRecord<T>> = new Map();

  #pagesShown = 0;
  // Each new first page replaces the previous request, including image
  // frames still in flight. Appending a page leaves the first page alive.
  #first?: AbortController;

  #searches: Subject<string> = new Subject();

  #debounce: number;

  #scheduler: SchedulerLike;
  // Bumped by each disconnect; a request keeps the value it started under
  // and settles only while that value is current.
  #connection = 0;
  #connected = false;
  /**
   * - fetch({ params, cursor }): one page as `{ items, cursor }`, cursor null
   *   at the end. A rejection reports `failed`. `params` is normalized
   *   (libraryRequest), so equal params mean the same rows.
   * - report(message): show a failure in the screen's banner.
   * - idOf(item): a row's stable id.
   *   A page may also name the `principal` that answered it and carry the
   *   account's `quota`.
   * - cache: `{ read(params), write(params, items, principal, revision),
   *   revision() }` (listing-cache.ts scope), or null. A load whose params
   *   it holds rows for paints them while the first page is fetched again;
   *   each first page shown is written back with the principal that answered
   *   it and the cache revision its request began under, so a patch made
   *   while it was in flight wins.
   *   When the cache scope has a `device` and `deviceView(params)` holds, a
   *   load with nothing in memory also reads the device record (`recall`):
   *   its rows paint if they land before the first page does.
   * - onShown({ items, principal, quota, append }): a page the machine
   *   accepted, as it reaches the screen. A superseded or abandoned reply
   *   never gets here.
   * - onRecalled({ rows, cards }): the device record whose rows just
   *   painted, for the grid's cards. Same rule: only a painted record.
   */
  constructor(
    {
      fetch,
      report = () => {},
      idOf,
      cache = null,
      onShown = () => {},
      onRecalled = () => {},
    }: ListingOptions<T>,
    {
      newKey = () => crypto.randomUUID(),
      debounce = SEARCH_DEBOUNCE_MS,
      scheduler = asyncScheduler,
    }: {
      newKey?: () => string;
      debounce?: number;
      scheduler?: SchedulerLike;
    } = {},
  ) {
    this.#fetch = fetch;
    this.#report = report;
    this.#idOf = idOf;
    this.#cache = cache;
    this.#onShown = onShown;
    this.#onRecalled = onRecalled;
    this.#newKey = newKey;
    this.#debounce = debounce;
    this.#scheduler = scheduler;
  }
  /**
   * Run typed searches while connected. Returns the disconnect, for a React
   *  effect's cleanup.
   */
  connect(): () => void {
    const connection = this.#connection;
    this.#connected = true;
    const subscription = this.#searches
      .pipe(debounceTime(this.#debounce, this.#scheduler))
      .subscribe((query) => {
        const params = this.params();
        if (query !== params.query) this.load({ ...params, query });
      });
    return () => {
      subscription.unsubscribe();
      if (connection !== this.#connection) return;
      this.#connection++;
      this.#connected = false;
      this.#first?.abort();
      this.#results.clear();
      this.#recalled.clear();
    };
  }
  snapshot() {
    return this.store.snapshot();
  }
  /**
   * What the listing lists, or would list first: the defaults until a load.
   */
  params(): ListingParams {
    const state = this.snapshot().state;
    return state.name === "idle" ? DEFAULT_PARAMS : state.params;
  }
  /**
   * List `params` from its first page now, superseding any request in
   *  flight. Params follow libraryRequest, so the request, the address and
   *  Back agree. Rows this tab showed for `params` before paint first;
   *  otherwise, for the view the device keeps, rows from the device paint if
   *  they land before the first page.
   */
  load(params: LibraryViewInput = DEFAULT_PARAMS): boolean {
    if (!this.#connected) return false;
    this.#pagesShown = 0;
    const next = libraryRequest(params);

    const type: "restore" | "recall" | "load" = this.#cache?.read(next)?.length
      ? "restore"
      : this.#cache?.device && this.#cache.deviceView?.(next)
        ? "recall"
        : "load";
    return this.#dispatch({ type, key: this.#newKey(), params: next });
  }
  /**
   * Ask again for the pages shown, with the rows still on screen (the tab
   * came back). A failed or kept first page loads again unless the server
   * already refused the filtered Project as missing (`project_not_found`).
   */
  refresh() {
    if (!this.#connected) return;
    const state = this.snapshot().state;
    const depth = Math.max(1, this.#pagesShown);
    if (state.name === "ready" || state.name === "stalled")
      this.#dispatch({ type: "recheck", key: this.#newKey() }, depth);
    else if ((state.name === "failed" || state.name === "kept") && state.code !== PROJECT_NOT_FOUND)
      this.#dispatch({ type: "load", key: this.#newKey(), params: state.params }, depth);
  }

  /**
   * List `query`, with the other params unchanged, once typing pauses
   *  (while connected).
   */
  search(query: unknown) {
    this.#searches.next(normalizePagesQuery(query));
  }
  /**
   * The next page, or a retry of the one that stalled.
   */
  more(): boolean {
    if (!this.#connected) return false;
    return this.#dispatch({ type: "more", key: this.#newKey() });
  }

  #dispatch(event: ListingEvent, depth = 1): boolean {
    const result = listingMachine.step(this.snapshot().state, event);
    if (result.rejected) return false;
    this.store.update((current) => ({ ...current, state: result.state }));
    for (const effect of result.effects) this.#run(effect, depth);
    return true;
  }

  #run(effect: ListingEffect, depth: number) {
    switch (effect.type) {
      case "fetch":
        return this.#request(effect, depth);
      case "paint": {
        const items = this.#cache?.read(effect.params) ?? [];
        this.store.update((current) => ({ ...current, items }));
        return;
      }
      case "read":
        return this.#readDevice(effect.key);
      case "recall": {
        const record = this.#recalled.get(effect.key);
        this.#recalled.delete(effect.key);
        this.store.update((current) => ({
          ...current,
          items: record?.rows ?? [],
          recalled: { projects: record?.projects, looseCount: record?.looseCount },
        }));
        if (record) this.#onRecalled(record);
        return;
      }
      case "show": {
        const answer = this.#results.get(effect.key) ?? (EMPTY_ANSWER as ListingStoredAnswer<T>);
        this.#results.delete(effect.key);
        const { firstItems, pageCount, revision, ...shown } = answer;
        const { items } = shown;
        this.#pagesShown = effect.append ? this.#pagesShown + 1 : (pageCount ?? 1);
        if (!effect.append) {
          const state = this.snapshot().state;
          this.#cache?.write(
            state.name === "idle" ? undefined : state.params,
            firstItems ?? items,
            answer.principal,
            revision,
            shown.cards,
            shown.looseCount,
          );
        }
        this.store.update((current) => ({
          ...current,
          items: effect.append ? appendRows(current.items, items, this.#idOf) : items,
        }));
        this.#onShown({ ...shown, append: effect.append });
        return;
      }
      case "report":
        return this.#report(effect.message);
    }
    const unknownEffect = effect as { type?: unknown };
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }
  /**
   * Read the device record for the request under `key`. A read that fails,
   *  finds nothing, or lands after a disconnect sends nothing; one that lands
   *  after the first page is refused by the machine.
   */
  #readDevice(key: string) {
    const connection = this.#connection;
    const device = this.#cache?.device;
    if (!device) return;
    Promise.resolve()
      .then(() => device.read())
      .then(
        (raw) => {
          const record = raw as ListingRecalledRecord<T> | null | undefined;
          if (
            connection !== this.#connection ||
            (!record?.rows?.length && !record?.projects?.length)
          )
            return;
          this.#recalled.set(key, record);
          if (!this.#dispatch({ type: "device", key })) this.#recalled.delete(key);
        },
        () => {},
      );
  }

  #request(
    { key, params, cursor }: { key: string; params: ListingParams; cursor: string | null },
    depth: number,
  ) {
    const connection = this.#connection;
    if (!cursor || !this.#first) {
      this.#first?.abort();
      this.#first = new AbortController();
    }
    const signal = this.#first.signal;
    const revision = this.#cache?.revision?.();
    const current = () => connection === this.#connection;

    let pending: ListingFetchResult<T> | Promise<ListingFetchResult<T>>;
    try {
      pending = this.#fetch({ params, cursor, signal });
    } catch (error) {
      pending = Promise.reject(error);
    }
    let pageCount = 1;
    let firstItems: readonly T[] | undefined;
    const refill = async (page: ListingFetchResult<T>) => {
      firstItems = Array.isArray(page.items) ? page.items : [];
      let items = firstItems;
      let cards = page.cards;
      let next = page.cursor;
      while (pageCount < depth && typeof next === "string" && next) {
        const state = this.snapshot().state;
        if (!current() || !("key" in state) || state.key !== key) break;
        const part = await this.#fetch({ params, cursor: next, signal });
        if (part.principal !== page.principal) throw new Error("Your account changed.");
        items = appendRows(items, Array.isArray(part.items) ? part.items : [], this.#idOf);
        if (part.cards) cards = { ...cards, ...part.cards };
        next = part.cursor;
        pageCount++;
      }
      return { ...page, items, cards, cursor: next };
    };
    const result = depth > 1 ? Promise.resolve(pending).then(refill) : Promise.resolve(pending);
    result.then(
      (page) => {
        if (!current()) return;
        const cards =
          page?.cards && typeof page.cards === "object" && !Array.isArray(page.cards)
            ? (page.cards as Record<string, unknown>)
            : undefined;
        this.#results.set(key, {
          items: Array.isArray(page?.items) ? (page.items as readonly T[]) : [],
          principal: typeof page?.principal === "string" && page.principal ? page.principal : null,
          quota: page?.quota ?? null,
          ...(typeof page?.looseCount === "number" ? { looseCount: page.looseCount } : {}),
          ...(cards ? { cards } : {}),
          revision,
          firstItems,
          pageCount,
        });
        const next = typeof page?.cursor === "string" && page.cursor ? page.cursor : null;
        if (!this.#dispatch({ type: "loaded", key, cursor: next })) this.#results.delete(key);
      },
      (error) => {
        if (!current()) return;
        const err = error as { code?: unknown } | null | undefined;
        const code = typeof err?.code === "string" && err.code ? err.code : null;
        this.#dispatch({
          type: "failed",
          key,
          message: failureMessage(error),
          code,
          unanswered: isUnansweredFailure(error),
        });
      },
    );
  }
}

const EMPTY_ANSWER: Readonly<ListingStoredAnswer<never>> = Object.freeze({
  items: Object.freeze([]),
  principal: null,
  quota: null,
  revision: undefined,
});

const nextCursor = (result: ListingToolResult | null | undefined): string | null =>
  typeof result?.next_cursor === "string" && result.next_cursor ? result.next_cursor : null;

/**
 * One library request: the Pages the account can open, narrowed by
 * list_pages' title search, `access` and `project_id`, in its `sort` order.
 * Defaults stay off the wire, so the plain listing is the bare call. The
 * page carries the answer's `principal`, `quota` and optional inline `cards`
 * for the Listing to hand on once it shows the page.
 */
export const pagesRequest =
  (
    call: ListingToolCall,
    {
      limit = PAGES_PER_REQUEST,
      includeCards,
    }: { limit?: number; includeCards?: () => boolean } = {},
  ) =>
  async ({
    params,
    cursor,
    signal,
  }: {
    params?: LibraryViewInput;
    cursor?: string | null;
    signal?: AbortSignal;
  }) => {
    const { query, access, sort, projectId } = libraryRequest(params);
    const withCards = includeCards?.() === true;
    const args = {
      limit,
      ...(query ? { query } : {}),
      ...(access ? { access } : {}),
      ...(sort !== LIBRARY_DEFAULTS.sort ? { sort } : {}),
      ...(projectId ? { project_id: projectId } : {}),
      ...(cursor ? { cursor } : {}),
    };
    const list = (arguments_: Record<string, unknown>) =>
      call("list_pages", arguments_, { signal }) as Promise<ListingToolResult>;
    let result: ListingToolResult;
    try {
      result = await list(withCards ? { ...args, include_cards: true } : args);
    } catch (error) {
      // A newer Grid can outlive a worker rollback. Retry just the old
      // worker's refusal of this optional argument, not an access or filter error.
      const refusal = error as Partial<import("./request.ts").RequestError> | null;
      if (
        !withCards ||
        refusal?.status !== 400 ||
        refusal.code !== "invalid_arguments" ||
        refusal.message !== "list_pages has no argument `include_cards`"
      )
        throw error;
      result = await list(args);
    }
    const cards =
      result.cards && typeof result.cards === "object" && !Array.isArray(result.cards)
        ? (result.cards as Record<string, unknown>)
        : undefined;
    return {
      items: result.pages ?? [],
      cursor: nextCursor(result),
      principal: result.principal ?? null,
      quota: result.quota ?? null,
      // Absent from Trash and from a server that predates the count.
      ...(typeof result.loose_count === "number" ? { looseCount: result.loose_count } : {}),
      ...(cards ? { cards } : {}),
    };
  };

/**
 * One /projects request. list_projects has no search or filter, so
 * `params` is unused. `first()`, when given, answers the first page: the
 * shell's shared list_projects request (project-list.ts), so /projects and
 * the shell never ask for it twice.
 */
export const projectsRequest =
  (
    call: ListingToolCall,
    {
      limit = PROJECTS_PER_REQUEST,
      first,
    }: { limit?: number; first?: () => Promise<unknown> } = {},
  ) =>
  async ({ cursor }: { cursor?: string | null }) => {
    const result = (
      !cursor && first
        ? await first()
        : await call("list_projects", { limit, ...(cursor ? { cursor } : {}) })
    ) as ListingToolResult;
    return {
      items: result.projects ?? [],
      cursor: nextCursor(result),
      ...(typeof result.principal === "string" ? { principal: result.principal } : {}),
    };
  };

/**
 * When a Page was last active: the time the Last activity sort orders by, so
 * the Last activity column and the date groups agree with the row order.
 * list_pages items carry `content_updated_at` (when the Page host last
 * accepted a content change, or null) and `updated_at` (when the catalog
 * entry last changed: a rename, move or share). The server's `activity_at`
 * key is `content_updated_at || updated_at` (worker/catalog-index.ts
 * activityKey); a local draft carries only `updated_at`.
 */
export const activityAt = (
  page: { content_updated_at?: string | null; updated_at?: string | null } | null | undefined,
): string | null => page?.content_updated_at || page?.updated_at || null;

/** Who owns a shared row, as list_pages names them: `key` tells owners
 * apart and names no account. */
export type RowOwner = { key: string; name: string; picture: string | null };
export type RowRole = "viewer" | "commenter" | "editor";

function rowOwner(value: unknown): RowOwner | null {
  if (!value || typeof value !== "object") return null;
  const { key, name, picture } = value as Record<string, unknown>;
  if (typeof key !== "string" || !key || typeof name !== "string" || !name) return null;
  return { key, name, picture: typeof picture === "string" && picture ? picture : null };
}

const rowRole = (value: unknown): RowRole | null =>
  value === "viewer" || value === "commenter" || value === "editor" ? value : null;

/**
 * A library row uses only the Project placement disclosed by the host.
 * Direct-only shares omit placement; Project members can retain it.
 * `local` marks a copy only this browser lists
 * (deviceRows): `pending` when it has never reached the server. `held`
 * marks a shared row's place from the device cache: no title, no link and
 * no card until the server lists it again (library-device-cache.ts).
 * A shared row carries its `owner` and the account's `role` on it when the
 * host named them; a held row carries neither.
 */
export function pageRow(
  page: ListingPageItem,
  projectTitles: Map<string, string> = new Map(),
  { local = false }: { local?: boolean } = {},
) {
  const projectId = page.project_id ?? null;
  const held = page.held === true;
  return {
    id: page.page_id,
    title: held ? "" : page.title || "Untitled",
    held,
    // A link carries the title's slug, and opening it in place pushes the
    // same address (onOpen's `slug`).
    href: pageLinkPath(page),
    slug: pageTitleSlug(page.title),
    activityAt: activityAt(page),
    // The grid keys a card by it, so an edit since the last ask asks again.
    contentUpdatedAt: page.content_updated_at ?? null,
    project: projectId
      ? {
          id: projectId,
          title: projectTitles.get(projectId) || "Project",
          href: projectListingPath(projectId),
        }
      : null,
    shared: page.shared === true,
    owner: held ? null : rowOwner(page.owner),
    role: held ? null : rowRole(page.role),
    // The live tables on it, which only a Project's listing names.
    ...(!held &&
      page.tables?.length && {
        tables: page.tables.map((table) => ({ ...table, title: tableTitle(table) })),
      }),
    local: local ? (page.pending ? "pending" : "copy") : null,
  };
}

/**
 * The local catalog's Pages (local-catalog.ts) the library shows above the
 * server's rows: copies with edits the host hasn't confirmed, and, when the
 * listing failed (offline), every copy this browser holds. They show on All
 * and Your items with no Project filter, since they carry no Project. The
 * server's search can't see them, so a search keeps those whose title holds
 * it (matchingPages, the Browse picker's rule). A copy the server rows
 * already hold shows once, as the server's row.
 *
 * A pending copy of a Page someone else owns (`owned: false`) shows only as
 * the server's row (or the device's held row for it): once the account
 * loses access the server stops listing it, and nothing else here can tell
 * (unlistedCopyShows). A copy of the account's own Page, or of unknown
 * ownership, still shows above, since the server's first page says nothing
 * about the Pages after it. Offline, ownership narrows nothing: every copy
 * shows on All, and pending copies show on Your items too.
 *
 * The ordering rule, from the first paint on: the server's order (its live
 * answer, or the device's copy of its last one) is the order. A pending copy
 * the server order holds shows once, in the server's place; one it doesn't
 * hold shows above it, most recently changed first. Because the device copy
 * paints first, a pending Page the server already lists never starts above
 * the grid and then jumps into it.
 *
 * A Project's content document (`contents`, its document IDs) is never a
 * Page: the server never lists it, so its local copy would otherwise look
 * like a draft forever. `contents` comes from list_projects, so a copy can
 * still show until that answers or if it fails.
 */
export function deviceRows<T extends PageListingLike & { title?: string | null }>(
  local: readonly T[] | null | undefined,
  items: readonly { page_id: string }[],
  view: Pick<ListingParams, "projectId" | "access" | "query">,
  { failed = false, contents = new Set() }: { failed?: boolean; contents?: Iterable<string> } = {},
): T[] {
  if (view.projectId || view.access === "shared") return [];
  const listed = new Set([...items.map((page) => page.page_id), ...contents]);
  const kept = (local ?? []).filter(
    (page) =>
      !listed.has(page.page_id) &&
      (failed ? Boolean(page.pending) || view.access === null : unlistedCopyShows(page)),
  );
  return view.query ? matchingPages(kept, view.query) : kept;
}

/**
 * Project titles by ID, for the Project label on library rows.
 */
export const projectTitles = (
  projects: readonly { project_id: string; title?: string | null }[] | null | undefined,
): Map<string, string> =>
  new Map((projects ?? []).map((project) => [project.project_id, project.title || "Untitled"]));

/**
 * What a listing screen shows besides its rows.
 */
export function listingView({ state, items }: { state: ListingState; items: readonly unknown[] }) {
  const params = state.name === "idle" ? DEFAULT_PARAMS : state.params;
  const busy = state.name === "idle" || state.name === "loading";
  return {
    // The first page is on its way and nothing from an earlier search shows.
    loading: busy && items.length === 0,
    // A new search runs while the previous rows still show.
    searching: busy && items.length > 0,
    // Rows remembered from earlier in this tab, kept on this device, or shown
    // before the tab came back, show while their first page is fetched again.
    // Nothing says so: they are the rows the account saw.
    refreshing:
      state.name === "refreshing" || state.name === "revalidating" || state.name === "rechecking",
    failed: state.name === "failed" || state.name === "kept",
    // The first page failed over device rows: the account's own rows stay.
    kept: state.name === "kept",
    // The server's code for a failed first page, or null.
    failureCode: state.name === "failed" || state.name === "kept" ? state.code : null,
    empty: (state.name === "ready" || state.name === "rechecking") && items.length === 0,
    canLoadMore: state.name === "ready" && state.cursor !== null,
    loadingMore: state.name === "more",
    stalled: state.name === "stalled",
    query: params.query,
    params,
  };
}
