import { onListingReturn } from "./listing-return.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ListingEmptyState } from "./EmptyStateArt.tsx";
import { ListSkeleton } from "./ListSkeleton.tsx";
// The Pages library, at / and /pages: every Page the account can open, with
// tabs for All, Your items and Shared with you, a Project filter, a sort, and
// group sections over the rows it has loaded. It renders from the shell
// chunk; nothing here imports the editor.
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
// The heading row, the tabs and the menus never move with the results. The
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
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { ViewerProfile } from "./ProfilePicture.tsx";
import {
  ArrowDownUp,
  ArrowUpRight,
  Boxes,
  CalendarDays,
  ChevronRight,
  FileText,
  HardDrive,
  Inbox as InboxIcon,
  LayoutGrid,
  List,
  Plus,
  Search,
  Trash2,
  UserRound,
  Users,
  X,
} from "lucide-react";
import {
  INBOX_PATH,
  LIBRARY_DEFAULTS,
  LIBRARY_SORTS,
  clampPagesQuery,
  groupApplies,
  libraryRequest,
  libraryPath,
  normalizeLibraryView,
  normalizePagesQuery,
  projectPath,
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
import { DEVICE_GROUP, groupAccent, groupRows } from "./library-groups.ts";
import { readFolds, toggleFold, writeFolds } from "./library-folds.ts";
import { listingCache, thumbnailView } from "./listing-cache.ts";
import { readDisplayMode, writeDisplayMode } from "./display-mode.ts";
import { Clock } from "./clock.ts";
import { FIRST_SCREEN_CARDS } from "../shared/card-stream.ts";
import { PageCardPreview } from "./PageCardPreview.tsx";
import { IDLE_CARD, PageCards, cardKeyOf, drawnCard } from "./page-cards.ts";
import { CardShrinkOffers } from "./card-shrink-offers.ts";
import { CardBackfillOffers } from "./card-backfill-offers.ts";
import { ChoiceMenu } from "./ChoiceMenu.tsx";
import { ProjectFilterBar } from "./ProjectFilterBar.tsx";
import { BODY_SEARCH_MEMORY, BodySearchLoader } from "./body-search-loader.ts";
import { Store, useStore } from "./store.ts";
import { ActivityTime, ListingFooter, follow, useConnected } from "./IndexViews.tsx";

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
const GetStarted = lazy(() => import("./GetStarted.tsx"));
export type LibraryProps = {
  tool: ToolCaller;
  principal?: string | null;
  view: LibraryViewInput;
  projects?: readonly LibraryProject[] | null;
  drafts?: readonly LibraryPageItem[];
  notice?: string;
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
    current: { change: (raw: string) => void; submit: (raw: string) => void } | null;
  } | null;
  onQuerySync?: ((query: string) => void) | null;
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
};

/**
 * The tabs, list_pages' `access`.
 */
export const LIBRARY_TABS: readonly { access: LibraryAccess; label: string }[] = Object.freeze([
  { access: null, label: "All" },
  { access: "owned", label: "Your items" },
  { access: "shared", label: "Shared with you" },
]);

/** Why the Project filter is unavailable on the shared tab. */
export const SHARED_PROJECT_REASON =
  "Projects hold only your own Pages. Switch to All or Your items to filter by Project.";
/** Why date groups are unavailable under the title sort. */
export const DATE_GROUP_REASON = "Sort by Last activity to group by date";
/** The Project menu's label for a `project` the account can't list. */
export const UNKNOWN_PROJECT = "Unknown Project";
export { PROJECT_NOT_FOUND };
/** What the library says about a Project filter it can't name. */
export const UNKNOWN_PROJECT_MESSAGE = "This Project isn't one you can open.";

/**
 * What an empty listing says, for the view it listed.
 */
export function emptyMessage(params: LibraryRequest): string {
  if (params.query) return `No Pages match “${params.query}”.`;
  if (params.projectId) return "No Pages in this Project.";
  if (params.access === "shared") return "Nothing is shared with you yet.";
  if (params.access === "owned") return "You have no Pages yet. Start one with New Page.";
  return "Start a page and write together.";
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
  projects,
  drafts = [],
  notice = "",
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
}: LibraryProps) {
  // The Get started screen names the account on its example's agent caret.
  const viewerProfile = useContext(ViewerProfile);
  const start = useMemo(() => normalizeLibraryView(shown), []);
  const [text, setText] = useState(start.query);
  const [group, setGroup] = useState(start.group);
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
  });
  latest.current = {
    onViewChange,
    onAnswer,
    onError,
    onQuerySync,
    onRefreshProjects,
    projects,
  };
  // One cache scope per mount: the account this library lists for.
  const scope = useMemo(() => cache?.scope(principal) ?? null, []);
  const [display, setDisplay] = useState(() => readDisplayMode(browser()));
  const displayNow = useRef(display);
  displayNow.current = display;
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
      includeCards: () => displayNow.current === "grid" && !!principal,
    });
    const created = new Listing({
      fetch: fetchPages,
      // A Project the account can't list says so beside its filter, with
      // the way out, rather than in the banner. When the filter bar still
      // carries that Project, ask the shell to refresh `list_projects` so
      // the deleted pill drops without waiting for a reload.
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
      onShown: ({ items: shownItems, cards: listedCards, quota, principal: answeredBy }) => {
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

  // Card previews for grid mode, one loader per mount. List mode never asks,
  // and neither does a grid that doesn't know its account.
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
  const visibleRows = useMemo(
    () => (textHitIds ? rows.filter((row) => row.local || !textHitIds.has(row.id)) : rows),
    [rows, textHitIds],
  );
  const projectsHeadingId = useId();
  const titlesHeadingId = useId();
  const showTitlesHeading = !!textSection?.results.length;
  const shownGroup = groupApplies(group, params.sort) ? group : null;
  const sections = useMemo(
    () => groupRows(visibleRows, shownGroup, { now }),
    [visibleRows, shownGroup, now],
  );
  // Folds for the grouping that shows. The account this library listed for
  // owns them; one it doesn't know folds for this visit only.
  const [folds, setFolds] = useState(() => readFolds(browser(), principal));
  const folded = shownGroup ? (folds[shownGroup] ?? EMPTY) : EMPTY;

  const changeFolds = (next: readonly string[]) => {
    if (!shownGroup) return;
    const kept = writeFolds(browser(), principal, shownGroup, next);
    if (kept) setFolds((current) => ({ ...current, [shownGroup]: kept }));
  };

  const toggleGroup = (key: string) => changeFolds(toggleFold(folded, key));

  // The controls show what was chosen, which a slow request hasn't listed yet.
  const chosen = normalizeLibraryView({ ...params, query: text, group });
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
  const Rows = display === "grid" ? PageGrid : PageList;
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
    : params.projectId
      ? "project"
      : params.access === "shared"
        ? "shared"
        : null;
  const emptyState = empty && (
    <ListingEmptyState
      state={view.canLoadMore || view.refreshing ? null : illustration}
      className="library-state"
      captionClassName="library-empty"
    >
      {emptyMessage(params)}
    </ListingEmptyState>
  );
  // A request for another view: the bar runs and the rows it replaces dim.
  const pending = view.loading || view.searching;
  const activeProjectTitle = activeProject ? activeProject.title || "Untitled" : null;
  // The host allows only the Project owner and editors to add Pages to a Project.
  const canCreateInActiveProject =
    !!activeProject &&
    !!onCreateInProject &&
    (activeProject.role === "owner" || activeProject.role === "editor");
  return (
    <main className="page-library index-view library-view">
      <h1 className="sr-only">Pages</h1>
      <div className="library-workspace-bar">
        <ProjectFilterBar
          projects={
            unknownProject ? projects?.filter((p) => p.project_id !== chosen.projectId) : projects
          }
          selectedProjectId={chosen.projectId}
          unknownProject={unknownProject}
          unavailable={chosen.access === "shared" ? SHARED_PROJECT_REASON : null}
          onSelect={(projectId: string | null) => choose({ projectId })}
          onOpenProject={onOpenProject}
          onCreateProject={onCreateProject}
        />
        {!searchBridge && (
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
        <div className="library-actions">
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
      </div>
      {activeProject && (
        <div
          className="library-project-banner"
          data-accent={groupAccent({ key: `project:${activeProject.project_id}` }).accent}
        >
          <div className="library-project-banner-info">
            <div className="library-project-banner-head">
              <span className="project-chit-dot" aria-hidden="true" />
              <strong className="library-project-banner-title">{activeProjectTitle}</strong>
            </div>
            {activeProject.description && (
              <span className="library-project-banner-desc">{activeProject.description}</span>
            )}
          </div>
          <div className="library-project-banner-actions">
            {canCreateInActiveProject && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="library-project-add bg-card whitespace-nowrap max-sm:h-10"
                disabled={creating}
                onClick={() => onCreateInProject?.(activeProject.project_id)}
              >
                <Plus size={15} aria-hidden="true" /> Add Page
              </Button>
            )}
            {onOpenProject && (
              <Button
                asChild
                variant="outline"
                size="sm"
                className="library-project-open bg-card whitespace-nowrap no-underline max-sm:h-10"
              >
                <a
                  href={projectPath(activeProject.project_id)}
                  onClick={follow(() => onOpenProject(activeProject.project_id))}
                >
                  Open Project <ArrowUpRight size={15} aria-hidden="true" />
                </a>
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="library-project-clear h-8 w-8 text-muted-foreground hover:text-foreground max-sm:h-10 max-sm:w-10"
              aria-label="Clear Project filter"
              title="Clear Project filter"
              onClick={() => choose({ projectId: null })}
            >
              <X size={15} aria-hidden="true" />
            </Button>
          </div>
        </div>
      )}
      <div className="library-controls">
        <div className="library-tabs">
          <div className="library-tabs-primary" role="group" aria-label="Show">
            {LIBRARY_TABS.map(({ access, label }) => (
              <button
                key={label}
                type="button"
                className="library-tab"
                aria-pressed={chosen.access === access}
                onClick={() =>
                  choose(access === "owned" ? { access } : { access, projectId: null })
                }
              >
                {label}
              </button>
            ))}
          </div>
          {onTrash && (
            <>
              <span className="library-tabs-sep" aria-hidden="true" />
              <button type="button" className="library-tab library-tab-trash" onClick={onTrash}>
                <Trash2 size={15} aria-hidden="true" /> Trash
              </button>
            </>
          )}
        </div>
        <div className="library-options">
          <div className="library-group-switch" role="group" aria-label="Group by">
            <button
              type="button"
              className="library-group-switch-button"
              aria-pressed={chosen.group === "date"}
              aria-disabled={!dateGroupAvailable || undefined}
              title={
                dateGroupAvailable
                  ? chosen.group === "date"
                    ? "Turn off date grouping"
                    : "Group by date"
                  : DATE_GROUP_REASON
              }
              onClick={() => {
                if (!dateGroupAvailable) return;
                choose({ group: chosen.group === "date" ? null : "date" });
              }}
            >
              By date
            </button>
            <button
              type="button"
              className="library-group-switch-button"
              aria-pressed={chosen.group === "project"}
              title={chosen.group === "project" ? "Turn off Project grouping" : "Group by Project"}
              onClick={() => choose({ group: chosen.group === "project" ? null : "project" })}
            >
              By Project
            </button>
          </div>
          <ChoiceMenu
            label="Sort"
            icon={ArrowDownUp}
            choices={LIBRARY_SORTS}
            value={chosen.sort}
            onChoose={(sort) => choose({ sort })}
          />
          <DisplayToggle mode={display} onChange={chooseDisplay} />
        </div>
        <span className="library-progress" data-active={pending} aria-hidden="true" />
      </div>
      {notice && (
        <p className="muted quota-notice" role="status">
          {notice}
        </p>
      )}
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
              onClick={() => choose({ projectId: null })}
            >
              Clear Project filter
            </button>
          </p>
        )}
        {matchingProjects.length > 0 && (
          <section className="library-matching-projects" aria-labelledby={projectsHeadingId}>
            <h2 className="library-text-heading" id={projectsHeadingId}>
              Projects
            </h2>
            <ul className="library-matching-projects-list" aria-labelledby={projectsHeadingId}>
              {matchingProjects.map((project) => {
                const title = project.title || "Untitled";
                const accent = groupAccent({ key: `project:${project.project_id}` }).accent;
                return (
                  <li
                    key={project.project_id}
                    className="library-matching-project"
                    data-accent={accent}
                  >
                    <Boxes className="library-matching-project-icon" size={18} aria-hidden="true" />
                    <div className="library-matching-project-main">
                      {onOpenProject ? (
                        <a
                          className="library-matching-project-link"
                          href={projectPath(project.project_id)}
                          onClick={follow(() => onOpenProject(project.project_id))}
                        >
                          {title}
                        </a>
                      ) : (
                        <span className="library-matching-project-link">{title}</span>
                      )}
                      {project.description && (
                        <span className="library-matching-project-desc">{project.description}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="subtle-button library-matching-project-filter"
                      aria-label={`Filter Pages in ${title}`}
                      onClick={() => choose({ projectId: project.project_id })}
                    >
                      Filter Pages
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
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
        {view.loading && rows.length === 0 && (
          <ListSkeleton
            variant={display === "grid" ? "grid" : "list"}
            className="index-status library-state"
          />
        )}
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
        {empty &&
        onStarter &&
        !params.query &&
        !params.access &&
        !params.projectId &&
        !normalizedQuery &&
        !chosen.access &&
        !chosen.projectId &&
        !view.canLoadMore &&
        !drafts?.length ? (
          <Suspense fallback={null}>
            <GetStarted
              fallback={emptyState}
              onCopy={onStarter}
              onBlank={onCreate}
              disabled={creating}
              account={viewerProfile}
            />
          </Suspense>
        ) : (
          emptyState
        )}
        {visibleRows.length > 0 && (
          <section aria-labelledby={showTitlesHeading ? titlesHeadingId : undefined}>
            {showTitlesHeading && (
              <h2 id={titlesHeadingId} className="library-text-heading library-titles-heading">
                In titles
              </h2>
            )}
            <Rows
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
            />
          </section>
        )}
        {!view.failed && (
          <ListingFooter view={view} listing={listing} label="Pages" onRetry={onRetry} />
        )}
      </div>
    </main>
  );
}

const EMPTY: readonly never[] = Object.freeze([]);

const NO_BODY_SEARCH: Readonly<BodySearchView> = Object.freeze({ section: null, available: false });

const NO_TEXT_SEARCH_STATE: BodySearchState | null = null;
/** The store the library reads while body search hasn't loaded. */
const NO_TEXT_SEARCH = new Store(NO_TEXT_SEARCH_STATE);

/** The window whose localStorage holds the display mode, when there is one. */
const browser = () => (typeof window === "undefined" ? undefined : window);

/**
 * The Inbox control: a link to /inbox with the count of threads waiting on
 * the person beside it. A count of zero, or one not known yet, shows no
 * number.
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
      aria-current={active ? "page" : undefined}
      aria-label={waiting > 0 ? `Inbox, ${waiting} waiting on you` : "Inbox"}
      onClick={follow(() => onOpen?.())}
    >
      <InboxIcon size={16} aria-hidden="true" /> Inbox
      {waiting > 0 && (
        <span className="library-inbox-count" aria-hidden="true">
          {waiting > 99 ? "99+" : waiting}
        </span>
      )}
    </a>
  );
}

/**
 * Grid or list, remembered for this browser.
 */
function DisplayToggle({
  mode,
  onChange,
}: {
  mode: DisplayMode;
  onChange: (mode: DisplayMode) => void;
}) {
  return (
    <div className="index-display" role="group" aria-label="Display">
      {DISPLAY_CHOICES.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          className="icon-button index-display-button"
          aria-label={label}
          aria-pressed={mode === value}
          onClick={() => onChange(value)}
        >
          <Icon aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

const DISPLAY_CHOICES: readonly {
  value: DisplayMode;
  label: string;
  Icon: import("lucide-react").LucideIcon;
}[] = Object.freeze([
  { value: "grid", label: "Grid view", Icon: LayoutGrid },
  { value: "list", label: "List view", Icon: List },
]);

/**
 * The icon beside a group's label, by its accent (groupAccent).
 */
const GROUP_ICONS: Readonly<Record<string, import("lucide-react").LucideIcon>> = Object.freeze({
  shared: Users,
  device: HardDrive,
  items: UserRound,
  date: CalendarDays,
});

/**
 * A group's heading: a disclosure button that folds the group's rows, with
 * its label and how many of its rows have loaded, which stay when folded. A
 * Project group links to its Project beside the button. The accent (a bar,
 * a tint and the label's color) helps the eye; the label names the group.
 */
function GroupHeading({
  labelId,
  listId,
  section,
  folded,
  onToggle,
  onOpenProject,
}: {
  labelId: string;
  listId: string;
  section: LibrarySection;
  folded: boolean;
  onToggle: (key: string) => void;
  onOpenProject: (projectId: string) => void;
}) {
  const count = section.rows.length;
  const { accent, recency } = groupAccent(section);
  const Icon = GROUP_ICONS[accent] ?? Boxes;
  return (
    <h2 className="library-group-heading" data-accent={accent} data-recency={recency ?? undefined}>
      <button
        type="button"
        className="library-group-toggle"
        aria-expanded={!folded}
        aria-controls={listId}
        onClick={() => onToggle(section.key)}
      >
        <ChevronRight className="library-group-chevron" size={16} aria-hidden="true" />
        <Icon className="library-group-icon" size={14} aria-hidden="true" />
        <span className="library-group-label" id={labelId}>
          {section.label}
        </span>
        <span className="library-group-count">
          <span aria-hidden="true">{count}</span>
          <span className="sr-only">
            {count} {count === 1 ? "Page" : "Pages"}
          </span>
        </span>
      </button>
      {section.href && section.projectId && (
        <a
          className="icon-button library-group-open"
          href={section.href}
          aria-label={`Open Project ${section.label}`}
          title="Open Project"
          onClick={follow(() => {
            if (section.projectId) onOpenProject(section.projectId);
          })}
        >
          <ArrowUpRight size={16} aria-hidden="true" />
        </a>
      )}
    </h2>
  );
}

/**
 * One section per group, or one unlabeled list. Each list is named for its
 * group, or "Pages". `children(section, name, list)` draws a section's list;
 * `list` holds its `id` and whether it is `folded`, when it draws nothing
 * but the empty, hidden list its heading controls.
 */
function Sections({
  sections,
  folded,
  onToggle,
  onOpenProject,
  children,
}: {
  sections: readonly LibrarySection[];
  folded: readonly string[];
  onToggle: (key: string) => void;
  onOpenProject: (projectId: string) => void;
  children: (
    section: LibrarySection,
    name: string,
    list: LibraryListInfo,
  ) => import("react").ReactNode;
}) {
  const prefix = useId();
  return sections.map((section, index) => {
    if (section.label === null)
      return (
        <div key={section.key}>{children(section, "Pages", { id: undefined, folded: false })}</div>
      );
    const shut = folded.includes(section.key);
    const list = { id: `${prefix}-list-${index}`, folded: shut };
    return (
      <section
        key={section.key}
        className="library-group"
        data-folded={shut}
        aria-labelledby={`${prefix}-label-${index}`}
      >
        <GroupHeading
          labelId={`${prefix}-label-${index}`}
          listId={list.id}
          section={section}
          folded={shut}
          onToggle={onToggle}
          onOpenProject={onOpenProject}
        />
        {children(section, section.label, list)}
      </section>
    );
  });
}

/**
 * Where a row comes from, in the Source column. A row only this browser
 * holds says "On this device", unless its group heading already does.
 */
function Source({
  row,
  grouping,
  onOpenProject,
}: {
  row: LibraryRow;
  grouping: LibraryGroup;
  onOpenProject: (projectId: string) => void;
}) {
  if (row.local && grouping)
    return (
      <span className="index-row-none" aria-hidden="true">
        —
      </span>
    );
  if (row.local)
    return (
      <Badge variant="secondary" className="index-row-local font-normal whitespace-nowrap">
        {DEVICE_GROUP.label}
      </Badge>
    );
  const project = row.project;
  if (project)
    return (
      <a
        className="index-row-project"
        href={project.href}
        aria-label={`Project ${project.title}`}
        onClick={follow(() => onOpenProject(project.id))}
      >
        <Boxes size={13} aria-hidden="true" />
        <span>{project.title}</span>
      </a>
    );
  if (row.shared) return <span className="index-row-shared">Shared</span>;
  return (
    <span className="index-row-none" aria-hidden="true">
      —
    </span>
  );
}

/**
 * List mode: Name, Source and Last activity columns. The column labels are
 * visual only; each cell names itself to assistive tech. The Name link covers
 * the row; the Project label sits above it as its own target. Grouped by
 * Project, the group heading names each row's source, so the Source column
 * goes.
 */
function PageList({
  sections,
  grouping,
  folded,
  onToggle,
  busy,
  now,
  onOpen,
  onOpenProject,
  onWarm,
}: LibraryRowsProps) {
  const source = grouping !== "project";
  return (
    <div
      className={`index-table library-results${source ? "" : " index-table-no-source"}`}
      aria-busy={busy}
    >
      <div className="index-columns" aria-hidden="true">
        <span className="index-column-name">Name</span>
        {source && <span className="index-column-source">Source</span>}
        <span className="index-column-updated">Last activity</span>
      </div>
      <Sections
        sections={sections}
        folded={folded}
        onToggle={onToggle}
        onOpenProject={onOpenProject}
      >
        {(section, name, list) => (
          <ul
            className="index-list index-page-list"
            aria-label={name}
            id={list.id}
            hidden={list.folded}
          >
            {(list.folded ? EMPTY : section.rows).map((row) =>
              row.held ? (
                <HeldRow key={row.id} source={source} />
              ) : (
                <li className="index-row index-page-row" key={row.id}>
                  <div className="index-cell-name">
                    <FileText className="index-row-icon" size={19} aria-hidden="true" />
                    <a
                      className="index-row-link"
                      href={row.href}
                      data-warm-page={row.shared || row.local ? undefined : row.id}
                      onPointerDown={onWarm}
                      onClick={follow(() => onOpen(row.id, { slug: row.slug }))}
                    >
                      {row.title}
                    </a>
                  </div>
                  {source && (
                    <div className="index-cell-source">
                      <Source row={row} grouping={grouping} onOpenProject={onOpenProject} />
                    </div>
                  )}
                  <div className="index-cell-updated">
                    <ActivityTime value={row.activityAt} now={now} />
                  </div>
                </li>
              ),
            )}
          </ul>
        )}
      </Sections>
    </div>
  );
}

/**
 * A shared row's place from the device cache (pageRow `held`): the shape
 * of a row with nothing in it, hidden from assistive tech, until the server
 * lists the row again or drops it. It names nothing and opens nothing.
 */
function HeldRow({ source }: { source: boolean }) {
  return (
    <li className="index-row index-page-row index-row-held" aria-hidden="true">
      <div className="index-cell-name">
        <FileText className="index-row-icon" size={19} aria-hidden="true" />
        <span className="index-row-link">{" "}</span>
      </div>
      {source && <div className="index-cell-source" />}
      <div className="index-cell-updated" />
    </li>
  );
}

/** Grid mode: each card is one link to its Page, so it carries no Project
 * label (a link inside a link). */
// The grid cards whose images load eagerly at high priority. The grid is at
// most 1200px wide with 200px columns and 1rem gaps (style.css, .index-grid),
// so its widest layout has 5 columns: this is its first row. The largest
// paint is the first card image to finish, and
// scripts/library-lcp-benchmark.mjs on Fast 4G over HTTP/2 measured the same
// LCP with 5, 10 or 20 eager images (2.40, 2.38 and 2.39 s, 24 captured cards
// at 1440x900). With nothing to gain from more, the first row keeps the
// fewest images ahead of everything else on the link. Measure before raising.
function PageGrid({
  sections,
  folded,
  onToggle,
  busy,
  onOpen,
  onOpenProject,
  onWarm,
  cards,
  shrink,
  backfill,
}: LibraryRowsProps) {
  const ordered = useMemo(
    () => sections.flatMap((section) => (folded.includes(section.key) ? [] : section.rows)),
    [sections, folded],
  );
  // Restored shared rows wait for list_pages. Neither observers nor
  // top-ups should race that answer with another access check.
  useEffect(
    () => cards.arrange(busy ? ordered.filter((row) => !row.shared) : ordered),
    [cards, ordered, busy],
  );
  // A held slot has no image, so it takes no place among eager cards.
  const first = useMemo(
    () =>
      new Set(
        ordered
          .filter((row) => !row.held)
          .slice(0, FIRST_SCREEN_CARDS)
          .map((row) => row.id),
      ),
    [ordered],
  );
  return (
    <div className="library-results" aria-busy={busy}>
      <Sections
        sections={sections}
        folded={folded}
        onToggle={onToggle}
        onOpenProject={onOpenProject}
      >
        {(section, name, list) => (
          <ul className="index-grid" aria-label={name} id={list.id} hidden={list.folded}>
            {(list.folded ? EMPTY : section.rows).map((row) => (
              <GridCard
                key={row.id}
                row={row}
                cards={cards}
                shrink={shrink}
                backfill={backfill}
                onOpen={onOpen}
                onWarm={onWarm}
                priority={first.has(row.id)}
                defer={busy && row.shared}
              />
            ))}
          </ul>
        )}
      </Sections>
    </div>
  );
}

/**
 * One grid card. A row the server listed asks for its card once it nears
 * the viewport; a row only this browser holds has none to ask for. A listed
 * row of the account's own Page offers its loaded card images to the shrink
 * pass, and a rich card with no picture to the backfill pass; the Page host
 * still decides whether either may upload.
 */
function GridCard({
  row,
  cards,
  shrink,
  backfill,
  onOpen,
  onWarm,
  priority,
  defer,
}: {
  row: LibraryRow;
  cards: PageCards;
  shrink?: CardShrinkOffers | null;
  backfill?: CardBackfillOffers | null;
  onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
  onWarm?: () => void;
  priority: boolean;
  defer: boolean;
}) {
  const element: import("react").RefObject<HTMLLIElement | null> = useRef(null);
  const cardRow = row;
  const key = cardKeyOf(cardRow);
  const listed = !defer && !row.local && !row.held;
  const owned = listed && !row.shared;
  const onImageLoaded = useMemo(
    () =>
      owned && shrink
        ? (image: CardImageRef, width: number, height: number) =>
            shrink.offer(row.id, image, width, height)
        : undefined,
    [owned, shrink, row.id],
  );
  useEffect(
    () => (listed ? cards.observe(element.current, cardRow) : undefined),
    // `row` is read when the key changes; its other fields don't change the ask.
    [cards, key, listed],
  );
  const state = useStore(cards.store, (current) => current.get(key) ?? IDLE_CARD);
  const card = drawnCard(state) as PageCardData | null;
  useEffect(() => {
    if (owned && backfill) backfill.offer(row.id, card);
  }, [owned, backfill, row.id, card]);
  // A held shared slot: the card's shape, no title, link or preview.
  if (row.held)
    return (
      <li className="index-card index-card-held" ref={element} aria-hidden="true">
        <div className="index-card-link">
          <span className="index-card-header">
            <FileText className="index-card-icon" size={16} aria-hidden="true" />
            <span className="index-card-title">{" "}</span>
          </span>
          <PageCardPreview card={null} />
        </div>
      </li>
    );
  return (
    <li className="index-card" ref={element}>
      <a
        className="index-card-link"
        href={row.href}
        data-warm-page={row.shared || row.local ? undefined : row.id}
        onPointerDown={onWarm}
        onClick={follow(() => onOpen(row.id, { slug: row.slug }))}
      >
        <span className="index-card-header">
          <FileText className="index-card-icon" size={16} aria-hidden="true" />
          <span className="index-card-title" title={row.title}>
            {row.title}
          </span>
        </span>
        <PageCardPreview card={card} priority={priority} onImageLoaded={onImageLoaded} />
      </a>
    </li>
  );
}
