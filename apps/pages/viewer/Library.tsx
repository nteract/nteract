import { onListingReturn } from "./listing-return.ts";
import { Button } from "@/components/ui/button";
import { ListingEmptyState } from "./EmptyStateArt.tsx";
import { ListSkeleton } from "./ListSkeleton.tsx";
// The Pages library, at / and /pages: the Pages the account can open, as one
// list per view. All Pages is the plain view at /pages; Shared with you
// (`show=shared`), Loose Pages (`project=none`) and a search (`q`) are views
// of the same listing, each with a sort and group sections over the rows it
// has loaded. Every list has one head (LibraryList.tsx ListHeader): a Home
// link, its name with a count, and at most one button. It renders from the
// shell chunk; nothing here imports the editor.
//
// At / (`home`), the plain view is Home (LibraryHome.tsx): the same rows
// drawn as Jump back in, Project covers, Loose Pages and Also changed, with
// no sort, grouping or display control, and links to All Pages, Shared with
// you and Trash. A search or Shared with you shows its list there.
//
// `project=<id>` lists one Project's Pages. Nothing in the app links to it (a
// Project opens at /project/<id>); the address stays for links made before.
//
// One Listing (listing.ts) owns the request and its rows. React keeps local
// UI state only: the search box's text, the grouping and the display. The
// view (search, tab, Project, sort, grouping) lives in the address, which the
// owner writes through onViewChange: a choice pushes a history entry, so
// Back undoes it; a typed search replaces the entry. Back and Forward between
// two library addresses hand the mounted library its new `view`: a grouping
// alone changes nothing on the wire, and focus stays where it was.
//
// In grid mode each card loads its Page's card preview as it scrolls into
// view (page-cards.ts); the loader lives as long as this mount.
//
// The Inbox control lives in the dashboard header (main.tsx). The shell's
// InboxCount (comment-inbox-count.ts) holds the waiting count; this library
// asks it to refresh after it paints and when the tab comes back into view.
//
// Group headings fold their rows. Which groups are folded is local UI state,
// kept per account and grouping in this browser (library-folds.ts), so a
// fold survives a reload, Load more and rows that join the group later.
//
// The head and the menus never move with the results. The
// results sit in one body with a fixed floor: loading, empty and failed
// states share one box there, and a new request shows as a bar along the
// control row and dimmed rows, never as a line pushed in above them.
//
// A first page this tab showed before paints from memory (listing-cache.ts)
// while the Listing asks for it again, so a return visit within the cache's
// age limit never starts blank. On a fresh load, the default view paints
// from this browser's device cache (library-device-cache.ts) once the
// account is known, cards included, and the server's answer replaces it in
// place: rows are keyed by Page ID, so a row still listed keeps its element.
// A device row opens through the host like any other. The library has no
// mutating row actions, so nothing on a device row waits for the live session.
// What a shown page says besides its rows (the account's quota, the principal
// that answered) goes to onAnswer.
//
// A non-empty query also asks search_pages (body-search.ts) for each request
// the Listing lists, so both searches share its debounce. Its matches show
// as the "In the text" section above the rows (BodySearchSection.tsx). That
// code is its own chunk, which BodySearchLoader (body-search-loader.ts)
// imports on the first listed query; until it is in, the library shows no
// body search. Body search is bound to `principal`, the account the library
// shows: it asks nothing while that is unknown, and the section shows only
// answers for it. A deployment without body search shows nothing of it and
// is never asked again in this tab for that account, nor is the chunk
// loaded for it.
import type { StarterId } from "../shared/starter-pages.ts";
import { ViewerProfile } from "./ProfilePicture.tsx";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createListChunk, listChunk } from "./list-chunk.ts";
import { Inbox as InboxIcon, Plus, Search, Trash2 } from "lucide-react";
import {
  INBOX_PATH,
  LIBRARY_DEFAULTS,
  NO_PROJECT,
  PAGES_PATH,
  TRASH_PATH,
  clampPagesQuery,
  groupApplies,
  isPlainHomeLibrary,
  libraryRequest,
  libraryPath,
  normalizeLibraryView,
  normalizePagesQuery,
  sameLibraryRequest,
  sameLibraryView,
} from "../shared/routes.ts";
import {
  Listing,
  PROJECT_NOT_FOUND,
  deviceRows,
  listingView,
  pageRow,
  pagesRequest,
  projectTitles,
} from "./listing.ts";
import { groupRows, ownerSections, peopleCount, sharedNote } from "./library-groups.ts";
import { readFolds, toggleFold, writeFolds } from "./library-folds.ts";
import { listingCache, thumbnailView } from "./listing-cache.ts";
import { trashCount } from "./quota.ts";
import { readDisplayMode, writeDisplayMode } from "./display-mode.ts";
import { Clock } from "./clock.ts";
import { FIRST_SCREEN_CARDS } from "../shared/card-stream.ts";
import { PageCards } from "./page-cards.ts";
import { LibraryHome, LibraryHomeSkeleton } from "./LibraryHome.tsx";
import { LOOSE_PAGES, homeSections } from "./library-home.ts";
import { CardShrinkOffers } from "./card-shrink-offers.ts";
import { CardBackfillOffers } from "./card-backfill-offers.ts";
import { BODY_SEARCH_MEMORY, BodySearchLoader } from "./body-search-loader.ts";
import { Store, useStore } from "./store.ts";
import { ListingFooter, follow, useConnected } from "./IndexViews.tsx";

export type LibraryAccess = import("../shared/routes.ts").LibraryAccess;
export type LibraryGroup = import("../shared/routes.ts").LibraryGroup;
export type LibraryRequest = import("../shared/routes.ts").LibraryRequest;
export type LibrarySort = import("../shared/routes.ts").LibrarySort;
export type LibraryView = import("../shared/routes.ts").LibraryView;
export type LibraryViewInput = import("../shared/routes.ts").LibraryViewInput;
export type DisplayMode = import("./display-mode.ts").DisplayMode;
export type IndexKind = import("./IndexViews.tsx").IndexKind;
export type LibraryRowProject = import("./library-groups.ts").LibraryRowProject;
export type FoldKind = import("./library-folds.ts").FoldKind;
export type FoldsByKind = import("./library-folds.ts").FoldsByKind;
export type ToolCaller = import("./body-search-loader.ts").ToolCaller;
export type BodySearchChunk = import("./body-search-loader.ts").BodySearchChunk;
export type BodySearch = import("./body-search.ts").BodySearch;
export type BodySearchView = import("./body-search.ts").BodySearchView;
export type BodySearchState = import("./body-search-machine.ts").BodySearchState;
export type ListingCache = import("./listing-cache.ts").ListingCache;
export type InboxCount = import("./comment-inbox-count.ts").InboxCount;
export type CountState = import("./comment-inbox-count.ts").CountState;
export type CardImageRef = import("./PageCardImage.tsx").CardImageRef;
export type PageCardData = import("./PageCardPreview.tsx").PageCardData;
export type LibraryProject = {
  project_id: string;
  title?: string;
  description?: string;
  document_id?: string;
  [key: string]: unknown;
};
export type LibraryPageItem = import("./listing.ts").ListingPageItem;
export type LibraryRow = ReturnType<typeof pageRow>;
export type LibrarySection = import("./library-groups.ts").LibraryRowSection<LibraryRow>;
export type LibraryAnswer = { quota: unknown; principal: string | null };
export type CardRowLike = import("./page-cards.ts").CardRowLike;
export type RecalledCardEntry = import("./page-cards.ts").RecalledCardEntry;
export type ListingParams = import("./listing-machine.ts").ListingParams;
export type LibraryOpenOptions = { slug?: string | null; anchor?: string | null };
export type LibraryViewChangeOptions = { replace?: boolean };
export type LibraryListInfo = { id: string | undefined; folded: boolean };
// The Get started screen's chunk, as an explicit load like the list's. React
// holds a Suspense boundary's content for 300 ms after its fallback paints,
// and the screen asks for its examples only once it mounts.
const getStartedChunk = createListChunk(() => import("./GetStarted.tsx"));
export type LibraryProps = {
  tool: ToolCaller;
  principal?: string | null;
  view: LibraryViewInput;
  /** This library is at /, where the plain view is Home. */
  home?: boolean;
  /** Go to / from another library address. */
  onHome?: () => void;
  /** Go to the full list at /pages, showing `view` when given. */
  onShowAll?: (view?: LibraryViewInput) => void;
  /** Go to /projects. */
  onShowProjects?: () => void;
  projects?: readonly LibraryProject[] | null;
  /** What is known of this account's Projects. Home's shape, and what an
   * empty library says, wait on list_projects' answer. */
  projectsStatus?: import("./project-list.ts").ProjectListStatus;
  /** Whether this account may make Pages. Every browser sign-in may (emptyMessage). */
  canWrite?: boolean;
  drafts?: readonly LibraryPageItem[];
  creating?: boolean;
  onViewChange: (view: LibraryView, options?: LibraryViewChangeOptions) => void;
  onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
  onOpenProject: (projectId: string) => void;
  onStarter?: (starter: StarterId) => Promise<void>;
  onCreate: () => void;
  onCreateInProject?: (projectId: string) => void;
  onCreateProject?: () => void;
  onTrash: () => void;
  onWarm?: () => void;
  onError: (message: string) => void;
  onRetry: (retry: () => void) => void;
  onRefreshProjects?: (options?: { fresh?: boolean }) => void;
  onAnswer?: (answer: LibraryAnswer) => void;
  cache?: ListingCache | null;
  searchMemory?: Map<string, boolean>;
  loadBodySearch?: () => BodySearchChunk | PromiseLike<BodySearchChunk>;
  clock?: Clock;
  inboxCount?: InboxCount | null;
  searchBridge?: {
    current: {
      change: (raw: string) => void;
      submit: (raw: string) => void;
      showShared: () => void;
    } | null;
  } | null;
  onQuerySync?: ((query: string) => void) | null;
  /** The shell renders Home's list links in the header on wide viewports. */
  headerNav?: boolean;
  /** The shell renders Home's New Page button in the header. */
  headerCreate?: boolean;
  /** Notifies the shell when Home shows the Get started hero so the header
   * New Page button softens to an outline beside Connect your agent. */
  onGetStartedChange?: (active: boolean) => void;
};
export type LibraryRowsProps = {
  sections: readonly LibrarySection[];
  grouping: LibraryGroup;
  folded: readonly string[];
  onToggle: (key: string) => void;
  busy: boolean;
  now: number;
  onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
  onOpenProject: (projectId: string) => void;
  onWarm?: () => void;
  cards: PageCards;
  shrink: CardShrinkOffers;
  backfill: CardBackfillOffers;
  /** How many of the grid's first cards load their images eagerly. */
  eager: number;
  /** Grid cards show each Page's age (the Loose Pages view). */
  aged?: boolean;
  /** Shared rows say what the account may do with them (Shared with you). */
  access?: boolean;
  /** The sections are people (ownerSections): the grid is a table for each. */
  people?: boolean;
  /** Every row has loaded, so a person's count is their whole count. */
  complete?: boolean;
  /** The rows are a search's matches, not all a person shared. */
  matches?: boolean;
  /** The rows sit under a heading of their own ("In titles"). */
  nested?: boolean;
  /** The people's tables opened past their fold, by section key. */
  opened?: readonly string[];
  onOpenTable?: (key: string) => void;
};

/** The list of every Page the account can open, at /pages. */
export const ALL_PAGES = "All Pages";
/** The list `show=owned` names. Nothing links to it; its address still opens. */
export const OWNED_PAGES = "Your Pages";
/** The list of other people's Pages the account can open (`show=shared`). */
export const SHARED_PAGES = "Shared with you";
/** The list an older `project=<id>` link opens; its banner names the Project. */
export const PROJECT_PAGES = "Project Pages";
export { PROJECT_NOT_FOUND };
/** What the library says about a Project filter it can't name. */
export const UNKNOWN_PROJECT_MESSAGE = "This Project isn't one you can open.";

/**
 * What an empty listing says, for the view it listed.
 */
export function emptyMessage(params: LibraryRequest, canWrite = true): string {
  if (params.query) return `No Pages match “${params.query}”.`;
  if (params.projectId === NO_PROJECT)
    return "No Loose Pages. A Page you make here is in no Project.";
  if (params.projectId) return "No Pages in this Project.";
  if (params.access === "shared") return "Nothing is shared with you yet.";
  // No browser sign-in lacks write: worker/auth.ts sets `canWrite: true` for
  // every cookie session. This covers a credential that does lack it, such as
  // a read-only API key or an OAuth grant without `pages:write`, if one ever
  // reaches the library.
  if (!canWrite) return "No Pages yet. Pages shared with you appear under Shared with you.";
  if (params.access === "owned") return "You have no Pages yet. Start one with New Page.";
  return "No Pages yet. Start one with New Page.";
}

/**
 * Whether a key press belongs to a field or editor rather than the page.
 */
const typing = (target: EventTarget | null): boolean => {
  const element = target as { closest?: (selector: string) => Element | null } | null;
  return !!element?.closest?.(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
  );
};

export function Library({
  tool,
  principal = null,
  view: shown,
  home = false,
  onHome,
  onShowAll,
  onShowProjects,
  projects,
  projectsStatus = "ready",
  canWrite = true,
  drafts = [],
  creating = false,
  onViewChange,
  onOpen,
  onOpenProject,
  onStarter,
  onCreate,
  onCreateInProject,
  onCreateProject,
  onTrash,
  onWarm,
  onError,
  onRetry,
  onRefreshProjects,
  onAnswer,
  cache = listingCache,
  searchMemory = BODY_SEARCH_MEMORY,
  loadBodySearch,
  clock: givenClock,
  inboxCount = null,
  searchBridge = null,
  onQuerySync = null,
  headerNav = false,
  headerCreate = false,
  onGetStartedChange,
}: LibraryProps) {
  // The Get started screen names the account on its example's agent caret.
  const viewerProfile = useContext(ViewerProfile);
  const start = useMemo(() => normalizeLibraryView(shown), []);
  const [text, setText] = useState(start.query);
  const [group, setGroup] = useState(start.group);
  // list_pages' `loose_count`, from the latest answer that carried one.
  const [looseTotal, setLooseTotal] = useState<number | null>(null);
  // How many Pages are in Trash, from the latest answer's quota.
  const [trashed, setTrashed] = useState(0);
  useEffect(() => {
    setLooseTotal(null);
    setTrashed(0);
  }, [principal]);
  const clock = useConnected(() => givenClock ?? new Clock());
  const now = useStore(clock.store);
  // The owner's latest callbacks, for the listing's subscription and replies.
  const latest = useRef({
    onViewChange,
    onAnswer,
    onError,
    onQuerySync,
    onRefreshProjects,
    projects,
    principal,
  });
  latest.current = {
    onViewChange,
    onAnswer,
    onError,
    onQuerySync,
    onRefreshProjects,
    projects,
    principal,
  };
  // One cache scope per mount: the account this library lists for.
  const scope = useMemo(() => cache?.scope(principal) ?? null, []);
  const [display, setDisplay] = useState(() => readDisplayMode(browser()));
  // The Loose Pages view is one grid in the sort's order: no grouping and no
  // list. It follows the view the address asks for, so its chrome and its
  // first request's cards don't wait for the listing to apply that view.
  const loose = normalizeLibraryView(shown).projectId === NO_PROJECT;
  const shownDisplay = loose ? "grid" : display;
  const displayNow = useRef(shownDisplay);
  displayNow.current = shownDisplay;
  // Whether Home shows, for the listing's requests. Set below, once the
  // chosen view is known.
  const overviewNow = useRef(false);
  // The grid's card loader, set once it exists, for cards the device kept
  // or list_pages delivered inline.
  const cardsRef: import("react").RefObject<PageCards | null> = useRef(null);
  const listing = useConnected(() => {
    const toolCall: import("./listing.ts").ListingToolCall = (operation, args, options) => {
      const state = created.snapshot().state;
      return tool(operation, args, {
        ...options,
        // Rechecks, restored rows and filtered views use ordinary JSON.
        cachedThumbnails:
          state.name === "loading" && thumbnailView(state.params)
            ? scope?.hasThumbnails
            : undefined,
      });
    };
    const fetchPages = pagesRequest(toolCall, {
      includeCards: () => (displayNow.current === "grid" || overviewNow.current) && !!principal,
    });
    const created = new Listing({
      fetch: fetchPages,
      // A Project the account can't list says so in the list, with the way
      // out, rather than in the banner. When the account's Projects still
      // hold that Project, ask the shell to refresh `list_projects` so its
      // banner drops without waiting for a reload.
      report: (message) => {
        const state = created.snapshot().state;
        if (
          (state.name !== "failed" && state.name !== "kept") ||
          state.code !== PROJECT_NOT_FOUND
        ) {
          latest.current.onError(message);
          return;
        }
        const missing = state.params.projectId;
        if (missing && latest.current.projects?.some((project) => project.project_id === missing)) {
          latest.current.onRefreshProjects?.({ fresh: true });
        }
      },
      idOf: (page) => String(page.page_id ?? ""),
      cache: scope,
      onShown: ({
        items: shownItems,
        cards: listedCards,
        quota,
        looseCount,
        principal: answeredBy,
      }) => {
        // Another account's count is not this one's, however late it lands.
        if (looseCount !== undefined && answeredBy === latest.current.principal)
          setLooseTotal(looseCount);
        if (answeredBy === latest.current.principal) setTrashed(trashCount(quota));
        if (listedCards) cardsRef.current?.accept(shownItems, listedCards, answeredBy);
        latest.current.onAnswer?.({ quota, principal: answeredBy });
      },
      onRecalled: (record) => {
        const recalled = record.cards as readonly RecalledCardEntry[] | null | undefined;
        cardsRef.current?.recall(recalled);
      },
    });
    return created;
  });
  // search_pages beside the title search, for each request the listing lists.
  const bodySearch = useConnected(
    () =>
      new BodySearchLoader({
        call: tool,
        memory: searchMemory,
        principal,
        ...(loadBodySearch ? { load: loadBodySearch } : {}),
      }),
  );
  // The request the address last showed. Mounting lists the route's own view,
  // so it never reports a change; a choice reports itself before it loads, and
  // a typed search is reported once it lists.
  const reported = useRef(libraryRequest(start));
  const groupNow = useRef(group);
  groupNow.current = group;
  useEffect(() => {
    reported.current = libraryRequest(start);
    listing.load(start);
    const subscription = listing.store
      .select(({ state }) => (state.name === "idle" ? undefined : state.params), sameLibraryRequest)
      .subscribe((listed) => {
        if (!listed || sameLibraryRequest(listed, reported.current)) return;
        const nextListed = listed as LibraryRequest;
        reported.current = nextListed;
        latest.current.onViewChange(
          normalizeLibraryView({ ...nextListed, group: groupNow.current }),
          { replace: true },
        );
      });
    const searched = listing.store
      .select(({ state }) => (state.name === "idle" ? undefined : state.params), sameLibraryRequest)
      .subscribe((listed) => {
        if (listed) bodySearch.show(listed);
      });
    return () => {
      subscription.unsubscribe();
      searched.unsubscribe();
    };
  }, [listing, bodySearch]);
  // A new `view` from the owner (Back or Forward to another library address)
  // takes effect here; one this library reported itself already shows.
  const shownKey = libraryPath("/", normalizeLibraryView(shown));
  const applied = useRef(shownKey);
  useEffect(() => {
    latest.current.onQuerySync?.(start.query);
  }, [start.query]);
  useEffect(() => {
    if (applied.current === shownKey) return;
    applied.current = shownKey;
    const next = normalizeLibraryView(shown);
    setGroup(next.group);
    if (sameLibraryRequest(next, listing.params())) return;
    setText(next.query);
    latest.current.onQuerySync?.(next.query);
    reported.current = libraryRequest(next);
    listing.load(next);
  }, [shownKey, listing]);
  // Wire the header's omni search box to this mounted library's Listing and
  // BodySearchLoader, so typing in the header shares the same debounce.
  useEffect(() => {
    if (!searchBridge) return;
    searchBridge.current = {
      change(raw: string) {
        const value = clampPagesQuery(raw);
        setText(value);
        listing.search(value);
      },

      submit(raw: string) {
        const value = clampPagesQuery(raw);
        setText(value);
        const next = { ...listing.params(), query: value };
        listing.load(next);
        bodySearch.show(next);
      },

      showShared() {
        chooseRef.current?.({ access: "shared", projectId: null });
      },
    };
    return () => {
      searchBridge.current = null;
    };
  }, [searchBridge, listing, bodySearch]);
  // Body search follows the account the library shows.
  useEffect(() => {
    bodySearch.bind(principal);
  }, [bodySearch, principal]);
  // The Inbox count is asked for after the library paints, beside its
  // listing, and again whenever this tab comes back into view. The shell
  // binds it to the signed-in account.
  useEffect(() => {
    if (!inboxCount) return;
    inboxCount.refresh();
    const again = () => {
      if (document.visibilityState === "visible") inboxCount.refresh();
    };
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [inboxCount, principal]);
  useEffect(
    () =>
      onListingReturn(() => {
        listing.refresh();
        latest.current.onRefreshProjects?.();
      }),
    [listing],
  );
  const snapshot = useStore(listing.store);
  const view = listingView(snapshot);
  // The loaded body search, once its chunk is in.
  useStore(bodySearch.store);
  const textSearch = bodySearch.search;
  const textModule = bodySearch.module;
  const textStore: import("./store.ts").ReadableStore<BodySearchState | null> =
    textSearch?.store ?? NO_TEXT_SEARCH;
  const bodyState = useStore(textStore);
  // The params a choice starts from: what is listed, with the text typed so
  // far, so a choice made mid-search carries it. Choosing what already shows
  // (the current tab, say) does nothing, unless the listing failed.

  const choose = (patch: LibraryViewInput) => {
    const listedParams = listing.params();
    const current = normalizeLibraryView({ ...listedParams, query: text, group });
    const restoreDefaultGroup =
      patch.sort !== undefined &&
      patch.group === undefined &&
      !groupApplies(LIBRARY_DEFAULTS.group, current.sort) &&
      groupApplies(LIBRARY_DEFAULTS.group, patch.sort) &&
      current.group === null;
    const next = normalizeLibraryView({
      ...current,
      ...patch,
      ...(restoreDefaultGroup ? { group: LIBRARY_DEFAULTS.group } : {}),
    });
    if (sameLibraryView(next, current) && !view.failed) return;
    setGroup(next.group);
    reported.current = libraryRequest(next);
    applied.current = libraryPath("/", next);
    latest.current.onViewChange(next, { replace: false });
    if (!sameLibraryRequest(next, listedParams) || view.failed) {
      listing.load(next);
      if (view.failed) bodySearch.show(next);
    }
  };
  const chooseRef = useRef(choose);
  chooseRef.current = choose;

  // Card previews for grid mode and Home, one loader per mount. List mode
  // never asks, and neither does a grid that doesn't know its account.
  // Cards the device kept draw at once and are asked for again; each answer
  // is kept for the next visit.
  const cards = useConnected(
    () =>
      new PageCards({
        tool: tool as import("./page-cards.ts").PageCardsTool,
        principal,
        onCards: (entries) => scope?.device?.cards(entries),
      }),
  );
  cardsRef.current = cards;
  // Card images of the account's own Pages that are larger than a capture,
  // for this visit's shrink pass (card-shrink-offers.ts).
  const shrink = useConnected(() => new CardShrinkOffers());
  // Rich JSON cards of the account's own Pages with no picture, for this
  // visit's backfill pass (card-backfill-offers.ts).
  const backfill = useConnected(() => new CardBackfillOffers({ principal }));
  const chooseDisplay = useCallback((mode: DisplayMode) => {
    const shown = writeDisplayMode(browser(), mode);
    if (shown) setDisplay(shown);
  }, []);

  const search: import("react").RefObject<HTMLInputElement | null> = useRef(null);
  useEffect(() => {
    if (searchBridge) return;

    const focusSearch = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.defaultPrevented || event.metaKey || event.ctrlKey) return;
      if (
        event.altKey ||
        typing(event.target) ||
        document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')
      )
        return;
      event.preventDefault();
      search.current?.focus();
    };
    document.addEventListener("keydown", focusSearch);
    return () => document.removeEventListener("keydown", focusSearch);
  }, [searchBridge]);

  const params = view.params;
  const titles = useMemo(() => projectTitles(projects), [projects]);
  // A failed first page lists nothing, except over device rows: the
  // account's own stay, held shared slots go (listing-machine.ts `kept`).

  const items: readonly LibraryPageItem[] = useMemo(() => {
    const rawItems = snapshot.items as readonly LibraryPageItem[];
    return view.kept ? rawItems.filter((page) => !page.held) : view.failed ? EMPTY : rawItems;
  }, [view.kept, view.failed, snapshot.items]);
  const contents = useMemo(() => {
    const ids: Set<string> = new Set();
    for (const project of projects ?? []) {
      if (project.document_id) ids.add(project.document_id);
    }
    return ids;
  }, [projects]);

  const local: readonly LibraryPageItem[] = useMemo(
    () => deviceRows(drafts, items, params, { failed: view.failed, contents }),
    [drafts, items, params, view.failed, contents],
  );

  const rows: LibraryRow[] = useMemo(
    () => [
      ...local.map((page) => pageRow(page, titles, { local: true })),
      ...items.map((page) => pageRow(page, titles)),
    ],
    [local, items, titles],
  );
  const normalizedQuery = normalizePagesQuery(text);
  // The section shows only while the box holds a query, so clearing it
  // takes the section away before the listing lists the empty query, and
  // only for the account shown, so another account's render before the
  // rebind shows none of it.
  const body =
    textSearch && textModule && bodyState && textSearch.principal === (principal || null)
      ? textModule.bodySearchView(bodyState, params.access)
      : NO_BODY_SEARCH;
  const textSection = normalizedQuery ? body.section : null;
  // Pages already shown with snippets in "In the text" don't repeat below in
  // the title-match rows; stale results from an earlier query never hide rows,
  // and unsynced local device rows stay visible since they carry local state.
  const textHitIds = useMemo(
    () =>
      textSection && !textSection.stale && textSection.results.length > 0
        ? new Set(textSection.results.map((hit) => hit.page_id))
        : null,
    [textSection],
  );
  // While a request for Shared with you is out, the listing still holds the
  // rows of the view it replaces (`view.searching`). Those may not be shared
  // Pages: left in, the account's own Pages would sit under an owner who
  // shared them. Of rows held over, only shared ones show, and the skeleton
  // stands in when none do. Rows this list's own answer brought all show.
  const shared = view.params.access === "shared";
  const heldOver = shared && view.searching;
  const listRows = useMemo(
    () => (heldOver ? rows.filter((row) => row.shared) : rows),
    [heldOver, rows],
  );
  const visibleRows = useMemo(
    () => (textHitIds ? listRows.filter((row) => row.local || !textHitIds.has(row.id)) : listRows),
    [listRows, textHitIds],
  );
  const titlesHeadingId = useId();
  const showTitlesHeading = !!textSection?.results.length;
  // Shared with you shows by person or as one list by date; the date and
  // Project groupings belong to the other lists. Its address keeps the choice
  // as the grouping: `group=none` is the list by date, and anything else is by
  // person. A sort with no dates (an older link's `sort=title`) is by person.
  const byPerson = shared && personView(group, params.sort);
  const shownGroup = !loose && !shared && groupApplies(group, params.sort) ? group : null;
  const sections = useMemo(
    () => (byPerson ? ownerSections(visibleRows) : groupRows(visibleRows, shownGroup, { now })),
    [byPerson, visibleRows, shownGroup, now],
  );
  const people = useMemo(
    () => (shared ? peopleCount(ownerSections(listRows)) : 0),
    [shared, listRows],
  );
  // The people's tables a "Show all" opened, for this visit: they stay open
  // through By date, the list display and back.
  const [openTables, setOpenTables] = useState<readonly string[]>(EMPTY);
  const openTable = useCallback(
    (key: string) => setOpenTables((keys) => (keys.includes(key) ? keys : [...keys, key])),
    [],
  );
  // Folds for the grouping that shows. The account this library listed for
  // owns them; one it doesn't know folds for this visit only. An owner's
  // group folds for this visit only.
  const [folds, setFolds] = useState(() => readFolds(browser(), principal));
  const [ownerFolds, setOwnerFolds] = useState<readonly string[]>(EMPTY);
  const folded = byPerson ? ownerFolds : shownGroup ? (folds[shownGroup] ?? EMPTY) : EMPTY;

  const changeFolds = (next: readonly string[]) => {
    if (byPerson) return setOwnerFolds(next);
    if (!shownGroup) return;
    const kept = writeFolds(browser(), principal, shownGroup, next);
    if (kept) setFolds((current) => ({ ...current, [shownGroup]: kept }));
  };

  const toggleGroup = (key: string) => changeFolds(toggleFold(folded, key));

  // The controls show what was chosen, which a slow request hasn't listed yet.
  const chosen = normalizeLibraryView({ ...params, query: text, group });
  // Home shows for the plain view at /: nothing searched, filtered,
  // re-sorted or regrouped. Its rows are the listing's, most recently active first.
  const overview = !params.query && isPlainHomeLibrary(home ? "home" : "pages", chosen);
  overviewNow.current = overview;
  // The list's parts, once its chunk has loaded. Home needs none of them.
  const listState = useSyncExternalStore(listChunk.subscribe, listChunk.snapshot);
  const list = listState.name === "ready" ? listState.module : null;
  useEffect(() => {
    if (!overview && listChunk.snapshot().name === "idle") listChunk.request();
  }, [overview]);
  // A library that opens on a list waits for the list's chunk behind one
  // skeleton, so nothing paints and then moves when the head and the controls
  // arrive. Once anything has shown, the screen stays: a switch from Home
  // changes it under the header anyway.
  const [painted, setPainted] = useState(false);
  const waitingForList = !overview && !list && listState.name !== "failed" && !painted;
  useEffect(() => {
    if (!waitingForList) setPainted(true);
  }, [waitingForList]);
  // Whether the rows are every row: the last settled answer had no cursor.
  // A recheck over rows that still show keeps what that answer said.
  // It holds for the request that answer was for: rows a new request still
  // shows are another list's.
  const settledComplete = useRef<LibraryRequest | null>(null);
  if (snapshot.state.name === "ready")
    settledComplete.current = snapshot.state.cursor === null ? snapshot.state.params : null;
  else if (view.loading || view.failed) settledComplete.current = null;
  const complete = !!settledComplete.current && sameLibraryRequest(settledComplete.current, params);
  const homeView = useMemo(
    () =>
      overview
        ? homeSections(rows, projects, {
            complete,
            looseTotal,
            projectsKnown: projectsStatus === "ready",
          })
        : null,
    [overview, rows, projects, complete, looseTotal, projectsStatus],
  );
  // A `project` list_pages refused as one the account can't list. The
  // account's Projects can't decide it: they are list_projects' first page,
  // and a Project created a moment ago may not be in them yet.
  const unknownProject =
    !!chosen.projectId &&
    view.failureCode === PROJECT_NOT_FOUND &&
    params.projectId === chosen.projectId;
  // A Project may be shared again. Retry only when the missing ID reappears,
  // never just because another copy of a stale Project list arrived.
  const absent = useRef<string | null>(null);
  useEffect(() => {
    const id = unknownProject ? params.projectId : null;
    const returned = id && id === absent.current && titles.has(id);
    absent.current = id && !titles.has(id) ? id : null;
    if (returned && listing.snapshot() === snapshot) listing.load(params);
  }, [listing, snapshot, params, unknownProject, titles]);
  const activeProject = useMemo(
    () =>
      chosen.projectId && !unknownProject
        ? ((projects ?? []).find((project) => project.project_id === chosen.projectId) ?? null)
        : null,
    [projects, chosen.projectId, unknownProject],
  );
  const dateGroupAvailable = groupApplies("date", chosen.sort);
  const matchingProjects = useMemo(() => {
    if (!normalizedQuery || chosen.projectId || chosen.access === "shared") return EMPTY;
    const needle = normalizedQuery.toLowerCase();
    return (projects ?? [])
      .filter((project) => (project.title || "Untitled").toLowerCase().includes(needle))
      .slice(0, 5);
  }, [projects, normalizedQuery, chosen.projectId, chosen.access]);
  const empty = view.empty && rows.length === 0 && !unknownProject && !textSection?.results.length;
  const completedSearch =
    bodyState?.name === "unavailable" ||
    (bodyState?.name === "shown" &&
      bodyState.request.query === normalizedQuery &&
      bodyState.request.projectId === params.projectId &&
      bodyState.request.access === params.access &&
      body.available &&
      !textSection);
  const illustration = params.query
    ? completedSearch && params.query === normalizedQuery && !matchingProjects.length
      ? "search"
      : null
    : params.projectId && params.projectId !== NO_PROJECT
      ? "project"
      : params.access === "shared"
        ? "shared"
        : null;
  // Nothing in the default unfiltered view. `empty` counts the copies on this
  // device that the list shows (deviceRows). A copy it hides, such as a synced
  // one of a Page in Trash, leaves the view empty.
  const nothingYet =
    empty &&
    !params.query &&
    !params.access &&
    !params.projectId &&
    !normalizedQuery &&
    !chosen.access &&
    !chosen.projectId;
  // What an empty library says depends on whether the account has Projects:
  // the skeleton holds until list_projects answers, and a request that failed
  // offers another.
  const awaitingProjects =
    nothingYet && (projectsStatus === "idle" || projectsStatus === "loading");
  const projectsFailed = nothingYet && projectsStatus === "failed";
  const emptyState = empty && !awaitingProjects && !projectsFailed && (
    <ListingEmptyState
      state={view.canLoadMore || view.refreshing ? null : illustration}
      className="library-state"
      captionClassName="library-empty"
    >
      {emptyMessage(params, canWrite)}
    </ListingEmptyState>
  );
  // Home draws once there is something to draw: a row, or a Project once the
  // first rows have answered. An account with neither gets the empty state.
  // While Home's own first page loads over rows another view left (a search
  // cleared, Back from Shared with you), those rows are not Home's: the
  // skeleton shows until the answer replaces them. Rows this browser kept for
  // Home itself arrive under revalidating, and do show.
  const homeRowsStale = overview && view.searching;
  const showHome =
    overview &&
    !homeRowsStale &&
    (rows.length > 0 || (!view.loading && !view.failed && !!projects?.length));
  // An account with nothing in the default unfiltered view sees Get started,
  // with no list options (group, sort, display) above it. It draws at once, so
  // both listings must have answered: a reload of an account that has Pages or
  // Projects goes from the skeleton to them.
  const getStarted =
    nothingYet && projectsStatus === "ready" && !projects?.length && !view.canLoadMore
      ? onStarter
      : undefined;
  // Its chunk loads once no Page is listed, while list_projects may still be
  // out. The skeleton holds until both are in. If the chunk fails, the
  // ordinary empty state shows instead.
  const mayGetStarted = nothingYet && !projects?.length && !!onStarter;
  const startedState = useSyncExternalStore(getStartedChunk.subscribe, getStartedChunk.snapshot);
  const GetStarted = startedState.name === "ready" ? startedState.module.default : null;
  useEffect(() => {
    if (mayGetStarted && getStartedChunk.snapshot().name === "idle") getStartedChunk.request();
  }, [mayGetStarted]);
  const awaitingStarted = !!getStarted && !GetStarted && startedState.name !== "failed";
  const showingGetStarted = Boolean(getStarted && GetStarted);
  useEffect(() => {
    onGetStartedChange?.(showingGetStarted);
    return () => onGetStartedChange?.(false);
  }, [showingGetStarted, onGetStartedChange]);
  // A request for another view: the bar runs and the rows it replaces dim.
  const pending = view.loading || view.searching;
  const showHomeSkeleton =
    overview &&
    ((pending && listRows.length === 0) || homeRowsStale || awaitingProjects || awaitingStarted);
  // On compact viewports (when the shell moves list links out of the header)
  // tuck them into the Jump back in heading row — both while the Home skeleton
  // holds and once rows arrive — so the links stay fixed across loading.
  // Standalone <Library home /> mounts without headerCreate keep their controls
  // row intact.
  const listNavInHome =
    overview &&
    headerCreate &&
    !headerNav &&
    (showHomeSkeleton || (showHome && !!homeView?.recent.length));
  const homeNav =
    overview && !headerNav ? (
      <HomeListNav
        onShowAll={onShowAll ? () => onShowAll() : undefined}
        onShared={() => choose({ access: "shared", projectId: null })}
        onTrash={onTrash}
      />
    ) : null;
  const homeControlsEmpty = overview && headerCreate && (headerNav || listNavInHome);
  // The host allows only the Project owner and editors to add Pages to a Project.
  const canCreateInActiveProject =
    !!activeProject &&
    !!onCreateInProject &&
    (activeProject.role === "owner" || activeProject.role === "editor");
  // What the list's head says (LibraryList.tsx ListHeader): the list's name,
  // or "Search results" over a query with the list it searched. The count
  // shows once it is known: list_pages totals Loose Pages alone, so every
  // other list counts its rows when the last answer held them all.
  const listName = loose
    ? LOOSE_PAGES
    : shared
      ? SHARED_PAGES
      : params.projectId
        ? PROJECT_PAGES
        : params.access === "owned"
          ? OWNED_PAGES
          : ALL_PAGES;
  const searched = !!(params.query || normalizedQuery);
  // Whether the rows that show are a search's matches. A new request keeps
  // the rows of the one before it until it answers, so this follows the last
  // answer, not the box or the request that is out.
  const rowsSearched = useRef(false);
  if (!pending) rowsSearched.current = !!params.query;
  const total = loose ? looseTotal : complete && !view.failed ? rows.length : null;
  const heading = {
    title: searched ? "Search results" : listName,
    note: searched
      ? listName === ALL_PAGES
        ? null
        : `in ${listName === PROJECT_PAGES ? activeProject?.title || "a Project" : listName}`
      : total
        ? shared
          ? sharedNote(total, people)
          : `${total} ${total === 1 ? "Page" : "Pages"}`
        : null,
    // New Page makes a Page in no Project: not one for a list of other
    // people's Pages, and a Project's list has Add Page of its own.
    create: !shared && (loose || !params.projectId),
  };
  // A link on Home that opens a list unmounts with Home, and the keyboard's
  // place with it: the list's heading takes it. Focus that is somewhere (the
  // search field, while a query shows the list) stays there.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const cameFromHome = useRef(false);
  const listShown = !overview && !!list;
  useEffect(() => {
    if (overview) cameFromHome.current = true;
    else if (listShown && cameFromHome.current) {
      cameFromHome.current = false;
      const active = document.activeElement;
      if (!active || active === document.body) headingRef.current?.focus();
    }
  }, [overview, listShown]);
  if (waitingForList)
    return (
      <main className="page-library index-view library-view">
        <h1 className="sr-only">{heading.title}</h1>
        <ListSkeleton
          variant={shownDisplay === "grid" ? "grid" : "list"}
          className="index-status library-state"
        />
      </main>
    );
  return (
    <main className={`page-library index-view library-view${overview ? " library-home" : ""}`}>
      {overview ? (
        <h1 className="sr-only" ref={headingRef} tabIndex={-1}>
          Home
        </h1>
      ) : list ? (
        <list.ListHeader
          title={heading.title}
          note={heading.note}
          onHome={onHome}
          headingRef={headingRef}
        >
          {heading.create && (
            <Button type="button" onClick={() => onCreate?.()} disabled={creating}>
              <Plus size={18} aria-hidden="true" /> New Page
            </Button>
          )}
          {/* Shared with you makes no Page: its options take the button's place. */}
          {shared && !getStarted && (
            <list.LibraryOptions
              chosen={chosen}
              dateGroupAvailable={dateGroupAvailable}
              onChoose={choose}
              display={display}
              onDisplay={chooseDisplay}
              byPerson={personView(chosen.group, chosen.sort)}
            />
          )}
        </list.ListHeader>
      ) : (
        // The head is in the list's chunk, which didn't load.
        <>
          <a href="/" className="index-back-link" onClick={onHome && follow(onHome)}>
            Home
          </a>
          <h1 className="sr-only" ref={headingRef} tabIndex={-1}>
            {heading.title}
          </h1>
        </>
      )}
      {!overview && !searchBridge && (
        <form
          className="index-search library-search-form"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            // A search reports itself once it lists, like typing.
            const next = { ...listing.params(), query: text };
            listing.load(next);
            bodySearch.show(next);
          }}
        >
          <label className="picker-search library-search">
            <Search size={18} aria-hidden="true" />
            <input
              ref={search}
              aria-label="Search Pages"
              aria-keyshortcuts="/"
              placeholder="Search Pages"
              type="search"
              enterKeyHint="search"
              value={text}
              onChange={(event) => {
                // Clamped here rather than by maxLength, which counts code
                // units and can keep half of an emoji.
                const value = clampPagesQuery(event.target.value);
                setText(value);
                listing.search(value);
              }}
            />
            {!text && (
              <kbd className="library-search-key" aria-hidden="true">
                /
              </kbd>
            )}
          </label>
        </form>
      )}
      {activeProject && list && (
        <list.ProjectBanner
          project={activeProject}
          creating={creating}
          onAddPage={canCreateInActiveProject ? onCreateInProject : undefined}
          onOpenProject={onOpenProject}
          onClear={() => choose({ access: null, projectId: null })}
        />
      )}
      <div
        className={`library-controls${
          overview
            ? homeControlsEmpty
              ? " library-controls-empty"
              : " library-controls-home"
            : " library-controls-plain"
        }`}
      >
        {overview ? (
          <>
            {!listNavInHome && homeNav}
            {!headerCreate && (
              <div className="library-home-actions">
                <Button
                  type="button"
                  className="library-create-button"
                  onClick={() => onCreate?.()}
                  disabled={creating}
                >
                  <Plus size={18} aria-hidden="true" />
                  <span className="library-create-label">New Page</span>
                </Button>
              </div>
            )}
          </>
        ) : (
          list &&
          !shared &&
          !getStarted && (
            <list.LibraryOptions
              chosen={chosen}
              dateGroupAvailable={dateGroupAvailable}
              onChoose={choose}
              display={display}
              onDisplay={chooseDisplay}
              sortOnly={loose}
            />
          )
        )}
        <span className="library-progress" data-active={pending} aria-hidden="true" />
      </div>
      <div className="library-body" data-stale={view.searching}>
        {/* Announces a request over rows that still show; the bar above is
            its visible half. */}
        <p className="sr-only" role="status">
          {view.searching ? (params.query || text ? "Searching…" : "Loading…") : ""}
        </p>
        {unknownProject && (
          <p className="library-filter-notice" role="status">
            <span>{UNKNOWN_PROJECT_MESSAGE}</span>
            <button
              type="button"
              className="subtle-button"
              onClick={() => choose({ access: null, projectId: null })}
            >
              Clear Project filter
            </button>
          </p>
        )}
        {matchingProjects.length > 0 && list && (
          <list.MatchingProjects projects={matchingProjects} onOpenProject={onOpenProject} />
        )}
        {/* Matches in Page text, above the title matches. */}
        {textSection && textModule && (
          <textModule.BodySearchSection
            section={textSection}
            now={now}
            onOpen={onOpen}
            onWarm={onWarm}
          />
        )}
        {/* Only over an empty body: above rows (pending copies on this
            device) it would push them down when the first page lands. The
            bar along the control row still runs. */}
        {((pending && listRows.length === 0) ||
          homeRowsStale ||
          awaitingProjects ||
          awaitingStarted) &&
          (overview ? (
            <LibraryHomeSkeleton
              className="library-state"
              listNav={listNavInHome ? homeNav : undefined}
            />
          ) : (
            <ListSkeleton
              variant={shownDisplay === "grid" ? "grid" : "list"}
              className="index-status library-state"
            />
          ))}
        {view.failed && !unknownProject && (
          <p className="index-status library-state">
            <button
              className="subtle-button"
              onClick={() =>
                onRetry(() => {
                  listing.load(params);
                  bodySearch.show(params);
                })
              }
            >
              Try again
            </button>
          </p>
        )}
        {projectsFailed && (
          <p className="index-status library-state" role="alert">
            Your Projects didn’t load.{" "}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                // This button leaves with the failure; the heading stays.
                headingRef.current?.focus();
                onRetry(() => onRefreshProjects?.());
              }}
            >
              Try again
            </Button>
          </p>
        )}
        {getStarted && GetStarted ? (
          <GetStarted
            fallback={emptyState}
            onCopy={getStarted}
            onBlank={onCreate}
            disabled={creating}
            account={viewerProfile}
            trashed={trashed}
            onTrash={onTrash}
          />
        ) : (
          !showHome && !awaitingStarted && emptyState
        )}
        {showHome && homeView && (
          <LibraryHome
            sections={homeView}
            now={now}
            busy={view.searching || view.refreshing}
            cards={cards}
            shrink={shrink}
            backfill={backfill}
            onOpen={onOpen}
            onOpenProject={onOpenProject}
            onWarm={onWarm}
            onCreateProject={onCreateProject}
            onShowProjects={onShowProjects}
            onShowAll={onShowAll}
            listNav={listNavInHome ? homeNav : undefined}
          />
        )}
        {!overview && listState.name === "failed" && (
          <p className="index-status library-state" role="alert">
            This list didn’t load.{" "}
            <Button type="button" variant="outline" size="sm" onClick={listChunk.request}>
              Try again
            </Button>
          </p>
        )}
        {!overview && visibleRows.length > 0 && (
          <section aria-labelledby={showTitlesHeading ? titlesHeadingId : undefined}>
            {showTitlesHeading && (
              <h2 id={titlesHeadingId} className="library-text-heading library-titles-heading">
                In titles
              </h2>
            )}
            {list ? (
              <list.LibraryRows
                display={shownDisplay}
                aged={loose}
                access={shared}
                people={byPerson}
                complete={complete}
                matches={rowsSearched.current}
                nested={showTitlesHeading}
                opened={openTables}
                onOpenTable={openTable}
                sections={sections}
                grouping={shownGroup}
                folded={folded}
                onToggle={toggleGroup}
                busy={view.searching || view.refreshing}
                now={now}
                onOpen={onOpen}
                onOpenProject={onOpenProject}
                onWarm={onWarm}
                cards={cards}
                shrink={shrink}
                backfill={backfill}
                eager={FIRST_SCREEN_CARDS}
              />
            ) : listState.name === "failed" ? null : (
              <ListSkeleton
                variant={shownDisplay === "grid" ? "grid" : "list"}
                className="index-status library-state"
              />
            )}
          </section>
        )}
        {/* Without the list's chunk there are no rows for more to join. */}
        {!overview && !view.failed && list && (
          <ListingFooter view={view} listing={listing} label="Pages" onRetry={onRetry} />
        )}
      </div>
    </main>
  );
}

const EMPTY: readonly never[] = Object.freeze([]);

/**
 * Whether Shared with you shows by person under `group` and `sort`: every
 * grouping but none, and any sort the list by date can't follow.
 */
export const personView = (group: LibraryGroup, sort: LibrarySort): boolean =>
  group !== null || !groupApplies("date", sort);

const NO_BODY_SEARCH: Readonly<BodySearchView> = Object.freeze({ section: null, available: false });

const NO_TEXT_SEARCH_STATE: BodySearchState | null = null;
/** The store the library reads while body search hasn't loaded. */
const NO_TEXT_SEARCH = new Store(NO_TEXT_SEARCH_STATE);

/** The window whose localStorage holds the display mode, when there is one. */
const browser = () => (typeof window === "undefined" ? undefined : window);

/**
 * Home's navigation links to each list screen (All Pages, Shared with you,
 * Trash). Wide viewports render this compactly in the dashboard header beside
 * the brand; narrower viewports render it beside Jump back in so half-width
 * windows keep the header spacious.
 */
export function HomeListNav({
  className = "",
  compact = false,
  onShowAll,
  onShared,
  onTrash,
}: {
  className?: string;
  compact?: boolean;
  onShowAll?: () => void;
  onShared?: () => void;
  onTrash?: () => void;
}) {
  return (
    <nav className={`home-lists${className ? ` ${className}` : ""}`} aria-label="Lists">
      <a href={PAGES_PATH} onClick={onShowAll && follow(onShowAll)}>
        All Pages
      </a>
      <a href={libraryPath("/", { access: "shared" })} onClick={onShared && follow(onShared)}>
        {compact ? (
          <>
            Shared<span className="sr-only"> with you</span>
          </>
        ) : (
          "Shared with you"
        )}
      </a>
      {onTrash && (
        <a href={TRASH_PATH} onClick={follow(onTrash)}>
          {!compact && <Trash2 size={15} aria-hidden="true" />} Trash
        </a>
      )}
    </nav>
  );
}

/**
 * The Inbox control: an icon link to /inbox with a superscript badge showing
 * the count of threads waiting on the person. A count of zero, or one not
 * known yet, shows no badge.
 */
export function InboxLink({
  waiting,
  active = false,
  onOpen,
}: {
  waiting: number;
  active?: boolean;
  onOpen?: () => void;
}) {
  return (
    <a
      className="subtle-button library-inbox"
      href={INBOX_PATH}
      title={waiting > 0 ? `Inbox (${waiting} waiting on you)` : "Inbox"}
      aria-current={active ? "page" : undefined}
      aria-label={waiting > 0 ? `Inbox, ${waiting} waiting on you` : "Inbox"}
      onClick={follow(() => onOpen?.())}
    >
      <InboxIcon size={18} aria-hidden="true" />
      {waiting > 0 && (
        <span className="library-inbox-count" aria-hidden="true">
          {waiting > 99 ? "99+" : waiting}
        </span>
      )}
    </a>
  );
}
