// @ts-check
// The Pages library, at / and /pages: every Page the account can open, with
// tabs for All, Your items and Shared with you, a Project filter, a sort, and
// group sections over the rows it has loaded. It renders from the shell
// chunk; nothing here imports the editor.
//
// One Listing (listing.mjs) owns the request and its rows. React keeps local
// UI state only: the search box's text, the grouping and the display. The
// view (search, tab, Project, sort, grouping) lives in the address, which the
// owner writes through onViewChange: a choice pushes a history entry, so
// Back undoes it; a typed search replaces the entry. Back and Forward between
// two library addresses hand the mounted library its new `view`: a grouping
// alone changes nothing on the wire, and focus stays where it was.
//
// In grid mode each card loads its Page's card preview as it scrolls into
// view (page-cards.mjs); the loader lives as long as this mount.
//
// The Inbox control lives in the dashboard header (main.jsx). The shell's
// InboxCount (comment-inbox-count.mjs) holds the waiting count; this library
// asks it to refresh after it paints and when the tab comes back into view.
//
// Group headings fold their rows. Which groups are folded is local UI state,
// kept per account and grouping in this browser (library-folds.mjs), so a
// fold survives a reload, Load more and rows that join the group later.
//
// The heading row, the tabs and the menus never move with the results. The
// results sit in one body with a fixed floor: loading, empty and failed
// states share one box there, and a new request shows as a bar along the
// control row and dimmed rows, never as a line pushed in above them.
//
// A first page this tab showed before paints from memory (listing-cache.mjs)
// while the Listing asks for it again, so a return visit within the cache's
// age limit never starts blank. On a fresh load, the default view paints
// from this browser's device cache (library-device-cache.mjs) once the
// account is known, cards included, and the server's answer replaces it in
// place: rows are keyed by Page ID, so a row still listed keeps its element.
// A device row opens through the host like any other. The library has no
// row action that changes anything (Copy link only copies), so nothing on
// a device row waits for the live session. What a shown page says besides its rows (the
// account's quota, the principal that answered) goes to onAnswer.
//
// A non-empty query also asks search_pages (body-search.mjs) for each request
// the Listing lists, so both searches share its debounce. Its matches show
// as the "In the text" section above the rows (BodySearchSection.jsx). That
// code is its own chunk, which BodySearchLoader (body-search-loader.mjs)
// imports on the first listed query; until it is in, the library shows no
// body search. Body search is bound to `principal`, the account the library
// shows: it asks nothing while that is unknown, and the section shows only
// answers for it. A deployment without body search shows nothing of it and
// is never asked again in this tab for that account, nor is the chunk
// loaded for it.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowDownUp,
  ArrowUpRight,
  Boxes,
  CalendarDays,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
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
} from "../shared/routes.mjs";
import {
  Listing,
  deviceRows,
  listingView,
  pageRow,
  pagesRequest,
  projectTitles,
} from "./listing.mjs";
import { DEVICE_GROUP, groupAccent, groupRows } from "./library-groups.mjs";
import {
  allFolded,
  foldAll,
  readFolds,
  toggleFold,
  unfoldAll,
  writeFolds,
} from "./library-folds.mjs";
import { listingCache } from "./listing-cache.mjs";
import { readDisplayMode, writeDisplayMode } from "./display-mode.mjs";
import { Clock } from "./clock.mjs";
import { PageCardPreview } from "./PageCardPreview.jsx";
import { IDLE_CARD, PageCards, cardKeyOf, drawnCard } from "./page-cards.mjs";
import { CardShrinkOffers } from "./card-shrink-offers.mjs";
import { ChoiceMenu } from "./ChoiceMenu.jsx";
import { ProjectFilterBar } from "./ProjectFilterBar.jsx";
import { BODY_SEARCH_MEMORY, BodySearchLoader } from "./body-search-loader.mjs";
import { Store, useStore } from "./store.mjs";
import { ActivityTime, ListingFooter, follow, useConnected } from "./IndexViews.jsx";

/**
 * @typedef {import("../shared/routes.mjs").LibraryAccess} LibraryAccess
 * @typedef {import("../shared/routes.mjs").LibraryGroup} LibraryGroup
 * @typedef {import("../shared/routes.mjs").LibraryRequest} LibraryRequest
 * @typedef {import("../shared/routes.mjs").LibrarySort} LibrarySort
 * @typedef {import("../shared/routes.mjs").LibraryView} LibraryView
 * @typedef {import("../shared/routes.mjs").LibraryViewInput} LibraryViewInput
 * @typedef {import("./display-mode.mjs").DisplayMode} DisplayMode
 * @typedef {import("./IndexViews.jsx").IndexKind} IndexKind
 * @typedef {import("./library-groups.mjs").LibraryRowProject} LibraryRowProject
 * @typedef {import("./library-folds.mjs").FoldKind} FoldKind
 * @typedef {import("./library-folds.mjs").FoldsByKind} FoldsByKind
 * @typedef {import("./body-search-loader.mjs").ToolCaller} ToolCaller
 * @typedef {import("./body-search-loader.mjs").BodySearchChunk} BodySearchChunk
 * @typedef {import("./body-search.mjs").BodySearch} BodySearch
 * @typedef {import("./body-search.mjs").BodySearchView} BodySearchView
 * @typedef {import("./body-search-machine.mjs").BodySearchState} BodySearchState
 * @typedef {import("./listing-cache.mjs").ListingCache} ListingCache
 * @typedef {import("./comment-inbox-count.mjs").InboxCount} InboxCount
 * @typedef {import("./comment-inbox-count.mjs").CountState} CountState
 * @typedef {import("./PageCardImage.jsx").CardImageRef} CardImageRef
 * @typedef {import("./PageCardPreview.jsx").PageCardData} PageCardData
 * @typedef {{
 *   project_id: string;
 *   title?: string;
 *   description?: string;
 *   document_id?: string;
 *   [key: string]: unknown;
 * }} LibraryProject
 * @typedef {import("./listing.mjs").ListingPageItem} LibraryPageItem
 * @typedef {ReturnType<typeof pageRow>} LibraryRow
 * @typedef {import("./library-groups.mjs").LibraryRowSection<LibraryRow>} LibrarySection
 * @typedef {{ quota: unknown; principal: string | null }} LibraryAnswer
 * @typedef {import("./page-cards.mjs").CardRowLike} CardRowLike
 * @typedef {import("./page-cards.mjs").RecalledCardEntry} RecalledCardEntry
 * @typedef {import("./listing-machine.mjs").ListingParams} ListingParams
 * @typedef {{ slug?: string | null; anchor?: string | null }} LibraryOpenOptions
 * @typedef {{ replace?: boolean }} LibraryViewChangeOptions
 * @typedef {{ id: string | undefined; folded: boolean }} LibraryListInfo
 * @typedef {{
 *   tool: ToolCaller;
 *   principal?: string | null;
 *   view: LibraryViewInput;
 *   projects?: readonly LibraryProject[] | null;
 *   drafts?: readonly LibraryPageItem[];
 *   notice?: string;
 *   creating?: boolean;
 *   onViewChange: (view: LibraryView, options?: LibraryViewChangeOptions) => void;
 *   onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
 *   onOpenProject: (projectId: string) => void;
 *   onCreate: () => void;
 *   onCreateInProject?: (projectId: string) => void;
 *   onCreateProject?: () => void;
 *   onTrash: () => void;
 *   onCopyLink: (pageId: string, href: string) => void;
 *   onWarm?: () => void;
 *   onError: (message: string) => void;
 *   onRetry: (retry: () => void) => void;
 *   onAnswer?: (answer: LibraryAnswer) => void;
 *   cache?: ListingCache | null;
 *   searchMemory?: Map<string, boolean>;
 *   loadBodySearch?: () => BodySearchChunk | PromiseLike<BodySearchChunk>;
 *   clock?: Clock;
 *   inboxCount?: InboxCount | null;
 *   searchBridge?: { current: { change: (raw: string) => void; submit: (raw: string) => void } | null } | null;
 *   onQuerySync?: ((query: string) => void) | null;
 * }} LibraryProps
 * @typedef {{
 *   sections: readonly LibrarySection[];
 *   grouping: LibraryGroup;
 *   folded: readonly string[];
 *   onToggle: (key: string) => void;
 *   busy: boolean;
 *   now: number;
 *   onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
 *   onOpenProject: (projectId: string) => void;
 *   onCopyLink: (pageId: string, href: string) => void;
 *   onWarm?: () => void;
 *   cards: PageCards;
 *   shrink: CardShrinkOffers;
 * }} LibraryRowsProps
 */

/** The tabs, list_pages' `access`.
 * @type {readonly { access: LibraryAccess; label: string }[]} */
export const LIBRARY_TABS = Object.freeze([
  { access: null, label: "All" },
  { access: "owned", label: "Your items" },
  { access: "shared", label: "Shared with you" },
]);

/** Why the Project filter is unavailable on the shared tab. */
export const SHARED_PROJECT_REASON =
  "Projects hold only your own Pages. Switch to All or Your items to filter by Project.";
/** The Group menu's actions over every shown group. */
export const FOLD_ALL = "Fold all";
export const UNFOLD_ALL = "Unfold all";
/** Why date groups are unavailable under the title sort. */
export const DATE_GROUP_REASON = "Sort by Last activity to group by date";
/** The Project menu's label for a `project` the account can't list. */
export const UNKNOWN_PROJECT = "Unknown Project";
/** list_pages' code for a `project_id` the account can't list: deleted,
 * someone else's, or mistyped (worker/spaces.mjs spaceNotFound). */
export const PROJECT_NOT_FOUND = "project_not_found";
/** What the library says about a Project filter it can't name. */
export const UNKNOWN_PROJECT_MESSAGE = "This Project isn't one you can open.";

/** What an empty listing says, for the view it listed.
 * @param {LibraryRequest} params
 * @returns {string} */
export function emptyMessage(params) {
  if (params.query) return `No Pages match “${params.query}”.`;
  if (params.projectId) return "No Pages in this Project.";
  if (params.access === "shared") return "Nothing is shared with you yet.";
  if (params.access === "owned") return "You have no Pages yet. Start one with New Page.";
  return "Start a page and write together.";
}

/** Whether a key press belongs to a field or editor rather than the page.
 * @param {EventTarget | null} target
 * @returns {boolean} */
const typing = (target) => {
  const element = /** @type {{ closest?: (selector: string) => Element | null } | null} */ (target);
  return !!element?.closest?.(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
  );
};

/** @param {ListingParams} params @returns {LibraryRequest} */
const asLibraryRequest = (params) =>
  /** @type {LibraryRequest} */ (/** @type {unknown} */ (params));

/** @param {LibraryRow} row @returns {CardRowLike} */
const asCardRow = (row) => /** @type {CardRowLike} */ (/** @type {unknown} */ (row));

/** @param {LibraryProps} props */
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
  onCreate,
  onCreateInProject,
  onCreateProject,
  onTrash,
  onCopyLink,
  onWarm,
  onError,
  onRetry,
  onAnswer,
  cache = listingCache,
  searchMemory = BODY_SEARCH_MEMORY,
  loadBodySearch,
  clock: givenClock,
  inboxCount = null,
  searchBridge = null,
  onQuerySync = null,
}) {
  const start = useMemo(() => normalizeLibraryView(shown), []);
  const [text, setText] = useState(start.query);
  const [group, setGroup] = useState(start.group);
  const clock = useConnected(() => givenClock ?? new Clock());
  const now = useStore(clock.store);
  // The owner's latest callbacks, for the listing's subscription and replies.
  const latest = useRef({ onViewChange, onAnswer, onError, onQuerySync });
  latest.current = { onViewChange, onAnswer, onError, onQuerySync };
  // One cache scope per mount: the account this library lists for.
  const scope = useMemo(() => cache?.scope(principal) ?? null, []);
  // The grid's card loader, set once it exists, for cards the device kept.
  /** @type {import("react").RefObject<PageCards | null>} */
  const cardsRef = useRef(null);
  const listing = useConnected(() => {
    const toolCall = /** @type {import("./listing.mjs").ListingToolCall} */ (tool);
    const fetchPages = pagesRequest(toolCall);
    const created = new Listing({
      fetch: ({ params, cursor }) =>
        /** @type {Promise<import("./listing.mjs").ListingFetchResult<import("./listing-cache.mjs").ListingCacheItem>>} */ (
          /** @type {unknown} */ (fetchPages({ params: asLibraryRequest(params), cursor }))
        ),
      // A Project the account can't list says so beside its filter, with
      // the way out, rather than in the banner.
      report: (message) => {
        const state = created.snapshot().state;
        const code = state.name === "failed" || state.name === "kept" ? state.code : null;
        if (code !== PROJECT_NOT_FOUND) latest.current.onError(message);
      },
      idOf: (page) => String(page.page_id ?? ""),
      cache: scope,
      onShown: ({ quota, principal: answeredBy }) =>
        latest.current.onAnswer?.({ quota, principal: answeredBy }),
      onRecalled: (record) => {
        const recalled = /** @type {readonly RecalledCardEntry[] | null | undefined} */ (
          record.cards
        );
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
      .select((current) => current.state.params, sameLibraryRequest)
      .subscribe((listed) => {
        if (!listed || sameLibraryRequest(listed, reported.current)) return;
        const nextListed = /** @type {LibraryRequest} */ (listed);
        reported.current = nextListed;
        latest.current.onViewChange(
          normalizeLibraryView({ ...nextListed, group: groupNow.current }),
          { replace: true },
        );
      });
    const searched = listing.store
      .select((current) => current.state.params, sameLibraryRequest)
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
    if (sameLibraryRequest(next, asLibraryRequest(listing.params()))) return;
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
      /** @param {string} raw */
      change(raw) {
        const value = clampPagesQuery(raw);
        setText(value);
        listing.search(value);
      },
      /** @param {string} raw */
      submit(raw) {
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
  const snapshot = useStore(listing.store);
  const view = listingView(snapshot);
  // The loaded body search, once its chunk is in.
  useStore(bodySearch.store);
  const textSearch = /** @type {BodySearch | null} */ (bodySearch.search);
  const textModule = /** @type {typeof import("./body-search-chunk.mjs") | null} */ (
    bodySearch.module
  );
  /** @type {import("./store.mjs").ReadableStore<BodySearchState | null>} */
  const textStore = textSearch?.store ?? NO_TEXT_SEARCH;
  const bodyState = useStore(textStore);
  // The params a choice starts from: what is listed, with the text typed so
  // far, so a choice made mid-search carries it. Choosing what already shows
  // (the current tab, say) does nothing, unless the listing failed.
  /** @param {LibraryViewInput} patch */
  const choose = (patch) => {
    const listedParams = asLibraryRequest(listing.params());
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

  const [display, setDisplay] = useState(() => readDisplayMode(browser()));
  // Card previews for grid mode, one loader per mount. List mode never asks,
  // and neither does a grid that doesn't know its account.
  // Cards the device kept draw at once and are asked for again; each answer
  // is kept for the next visit.
  const cards = useConnected(
    () =>
      new PageCards({
        tool: /** @type {import("./page-cards.mjs").PageCardsTool} */ (tool),
        principal,
        onCards: (entries) => scope?.device?.cards(entries),
      }),
  );
  cardsRef.current = cards;
  // Card images of the account's own Pages that are larger than a capture,
  // for this visit's shrink pass (card-shrink-offers.mjs).
  const shrink = useConnected(() => new CardShrinkOffers());
  const chooseDisplay = useCallback((/** @type {DisplayMode} */ mode) => {
    const shown = writeDisplayMode(browser(), mode);
    if (shown) setDisplay(shown);
  }, []);

  /** @type {import("react").RefObject<HTMLInputElement | null>} */
  const search = useRef(null);
  useEffect(() => {
    if (searchBridge) return;
    /** @param {KeyboardEvent} event */
    const focusSearch = (event) => {
      if (event.key !== "/" || event.defaultPrevented || event.metaKey || event.ctrlKey) return;
      if (event.altKey || typing(event.target) || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      search.current?.focus();
    };
    document.addEventListener("keydown", focusSearch);
    return () => document.removeEventListener("keydown", focusSearch);
  }, [searchBridge]);

  const params = asLibraryRequest(view.params);
  const titles = useMemo(() => projectTitles(projects), [projects]);
  // A failed first page lists nothing, except over device rows: the
  // account's own stay, held shared slots go (listing-machine.mjs `kept`).
  /** @type {readonly LibraryPageItem[]} */
  const items = useMemo(() => {
    const rawItems = /** @type {readonly LibraryPageItem[]} */ (snapshot.items);
    return view.kept ? rawItems.filter((page) => !page.held) : view.failed ? EMPTY : rawItems;
  }, [view.kept, view.failed, snapshot.items]);
  const contents = useMemo(() => {
    /** @type {Set<string>} */
    const ids = new Set();
    for (const project of projects ?? []) {
      if (project.document_id) ids.add(project.document_id);
    }
    return ids;
  }, [projects]);
  /** @type {readonly LibraryPageItem[]} */
  const local = useMemo(
    () => deviceRows(drafts, items, params, { failed: view.failed, contents }),
    [drafts, items, params, view.failed, contents],
  );
  /** @type {LibraryRow[]} */
  const rows = useMemo(
    () => [
      ...local.map((page) => pageRow(page, titles, { local: true })),
      ...items.map((page) => pageRow(page, titles)),
    ],
    [local, items, titles],
  );
  const shownGroup = groupApplies(group, params.sort) ? group : null;
  const sections = useMemo(() => {
    const grouped = groupRows(
      /** @type {readonly import("./library-groups.mjs").LibraryRowLike[]} */ (
        /** @type {unknown} */ (rows)
      ),
      shownGroup,
      { now },
    );
    return /** @type {LibrarySection[]} */ (/** @type {unknown} */ (grouped));
  }, [rows, shownGroup, now]);
  // Folds for the grouping that shows. The account this library listed for
  // owns them; one it doesn't know folds for this visit only.
  const [folds, setFolds] = useState(() => readFolds(browser(), principal));
  const folded = shownGroup ? (folds[shownGroup] ?? EMPTY) : EMPTY;
  const shownKeys = useMemo(
    () => sections.filter((section) => section.label !== null).map((section) => section.key),
    [sections],
  );
  /** @param {readonly string[]} next */
  const changeFolds = (next) => {
    if (!shownGroup) return;
    const kept = writeFolds(browser(), principal, shownGroup, next);
    if (kept) setFolds((current) => ({ ...current, [shownGroup]: kept }));
  };
  /** @param {string} key */
  const toggleGroup = (key) => changeFolds(toggleFold(folded, key));

  // The controls show what was chosen, which a slow request hasn't listed yet.
  const chosen = normalizeLibraryView({ ...params, query: text, group });
  // A `project` list_pages refused as one the account can't list. The
  // account's Projects can't decide it: they are list_projects' first page,
  // and a Project created a moment ago may not be in them yet.
  const unknownProject =
    !!chosen.projectId &&
    view.failureCode === PROJECT_NOT_FOUND &&
    params.projectId === chosen.projectId;
  const activeProject = useMemo(
    () =>
      chosen.projectId && !unknownProject
        ? ((projects ?? []).find((project) => project.project_id === chosen.projectId) ?? null)
        : null,
    [projects, chosen.projectId, unknownProject],
  );
  const dateGroupAvailable = groupApplies("date", chosen.sort);
  const everythingFolded = shownGroup ? allFolded(folded, shownKeys) : false;
  const normalizedQuery = normalizePagesQuery(text);
  const matchingProjects = useMemo(() => {
    if (!normalizedQuery || chosen.projectId || chosen.access === "shared") return EMPTY;
    const needle = normalizedQuery.toLowerCase();
    return (projects ?? [])
      .filter((project) => (project.title || "Untitled").toLowerCase().includes(needle))
      .slice(0, 5);
  }, [projects, normalizedQuery, chosen.projectId, chosen.access]);
  const Rows = display === "grid" ? PageGrid : PageList;
  // The section shows only while the box holds a query, so clearing it
  // takes the section away before the listing lists the empty query, and
  // only for the account shown, so another account's render before the
  // rebind shows none of it.
  const body =
    textSearch && textModule && bodyState && textSearch.principal === (principal || null)
      ? textModule.bodySearchView(bodyState, params.access)
      : NO_BODY_SEARCH;
  const textSection = normalizedQuery
    ? /** @type {import("./BodySearchSection.jsx").BodySearchView | null} */ (
        /** @type {unknown} */ (body.section)
      )
    : null;
  const empty = view.empty && rows.length === 0 && !unknownProject && !textSection?.results.length;
  // A request for another view: the bar runs and the rows it replaces dim.
  const pending = view.loading || view.searching;
  const activeProjectTitle = activeProject ? activeProject.title || "Untitled" : null;
  return (
    <main className="page-library index-view library-view">
      <h1 className="sr-only">Pages</h1>
      <div className="library-workspace-bar">
        <ProjectFilterBar
          projects={projects}
          selectedProjectId={chosen.projectId}
          unknownProject={unknownProject}
          unavailable={
            /** @type {null} */ (
              /** @type {unknown} */ (chosen.access === "shared" ? SHARED_PROJECT_REASON : null)
            )
          }
          onSelect={(/** @type {string | null} */ projectId) => choose({ projectId })}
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
          <button
            className="primary library-create-button"
            onClick={() => {
              if (activeProject && onCreateInProject) onCreateInProject(activeProject.project_id);
              else onCreate?.();
            }}
            disabled={creating}
          >
            <Plus size={18} aria-hidden="true" />
            <span className="library-create-label">
              {activeProjectTitle && onCreateInProject
                ? `New Page in ${activeProjectTitle}`
                : "New Page"}
            </span>
          </button>
        </div>
      </div>
      {activeProject && (
        <div
          className="library-project-banner"
          data-accent={groupAccent({ key: `project:${activeProject.project_id}` }).accent}
        >
          <div className="library-project-banner-info">
            <span className="project-chit-dot" aria-hidden="true" />
            <strong className="library-project-banner-title">{activeProjectTitle}</strong>
            {activeProject.description && (
              <span className="library-project-banner-desc">{activeProject.description}</span>
            )}
          </div>
          <div className="library-project-banner-actions">
            {onOpenProject && (
              <a
                className="subtle-button library-project-open"
                href={projectPath(activeProject.project_id)}
                onClick={follow(() => onOpenProject(activeProject.project_id))}
              >
                Open Project <ArrowUpRight size={15} aria-hidden="true" />
              </a>
            )}
            <button
              type="button"
              className="subtle-button"
              aria-label="Clear Project filter"
              onClick={() => choose({ projectId: null })}
            >
              <X size={14} aria-hidden="true" /> Clear
            </button>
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
          {shownGroup && shownKeys.length > 0 && (
            <button
              type="button"
              className="icon-button library-fold-button"
              aria-label={everythingFolded ? UNFOLD_ALL : FOLD_ALL}
              title={everythingFolded ? UNFOLD_ALL : FOLD_ALL}
              onClick={() =>
                changeFolds(everythingFolded ? unfoldAll() : foldAll(folded, shownKeys))
              }
            >
              {everythingFolded ? (
                <ChevronsUpDown size={16} aria-hidden="true" />
              ) : (
                <ChevronsDownUp size={16} aria-hidden="true" />
              )}
            </button>
          )}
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
          <section className="library-matching-projects" aria-label="Matching Projects">
            <h2 className="library-matching-projects-heading">
              Projects
              <span className="library-group-count">{matchingProjects.length}</span>
            </h2>
            <div className="library-matching-projects-list">
              {matchingProjects.map((project) => {
                const title = project.title || "Untitled";
                const accent = groupAccent({ key: `project:${project.project_id}` }).accent;
                return (
                  <div
                    key={project.project_id}
                    className="library-matching-project"
                    data-accent={accent}
                  >
                    <button
                      type="button"
                      className="library-matching-project-filter"
                      onClick={() => choose({ projectId: project.project_id })}
                    >
                      <span className="project-chit-dot" aria-hidden="true" />
                      <span>{title}</span>
                    </button>
                    {onOpenProject && (
                      <a
                        className="icon-button library-matching-project-open"
                        href={projectPath(project.project_id)}
                        aria-label={`Open Project ${title}`}
                        title="Open Project"
                        onClick={follow(() => onOpenProject(project.project_id))}
                      >
                        <ArrowUpRight size={14} aria-hidden="true" />
                      </a>
                    )}
                  </div>
                );
              })}
            </div>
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
          <p role="status" className="muted index-status library-state">
            Loading…
          </p>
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
          (params.query && body.available && textModule ? (
            <div className="library-state library-empty-state">
              <p className="muted index-status library-empty">{emptyMessage(params)}</p>
              <p className="muted library-empty-note">{textModule.SEARCH_COVERAGE}</p>
            </div>
          ) : (
            <p className="muted index-status library-empty library-state">{emptyMessage(params)}</p>
          ))}
        {rows.length > 0 && (
          <Rows
            sections={sections}
            grouping={shownGroup}
            folded={folded}
            onToggle={toggleGroup}
            busy={view.searching || view.refreshing}
            now={now}
            onOpen={onOpen}
            onOpenProject={onOpenProject}
            onCopyLink={onCopyLink}
            onWarm={onWarm}
            cards={cards}
            shrink={shrink}
          />
        )}
        {!view.failed && (
          <ListingFooter view={view} listing={listing} label="Pages" onRetry={onRetry} />
        )}
      </div>
    </main>
  );
}

/** @type {readonly never[]} */
const EMPTY = Object.freeze([]);
/** @type {Readonly<BodySearchView>} */
const NO_BODY_SEARCH = Object.freeze({ section: null, available: false });
/** @type {BodySearchState | null} */
const NO_TEXT_SEARCH_STATE = null;
/** The store the library reads while body search hasn't loaded. */
const NO_TEXT_SEARCH = new Store(NO_TEXT_SEARCH_STATE);

/** The window whose localStorage holds the display mode, when there is one. */
const browser = () => (typeof window === "undefined" ? undefined : window);

/** The Inbox control: a link to /inbox with the count of threads waiting on
 * the person beside it. A count of zero, or one not known yet, shows no
 * number.
 * @param {{ waiting: number; active?: boolean; onOpen?: () => void }} props */
export function InboxLink({ waiting, active = false, onOpen }) {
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

/** Grid or list, remembered for this browser.
 * @param {{ mode: DisplayMode; onChange: (mode: DisplayMode) => void }} props */
function DisplayToggle({ mode, onChange }) {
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
/** @type {readonly { value: DisplayMode; label: string; Icon: import("lucide-react").LucideIcon }[]} */
const DISPLAY_CHOICES = Object.freeze([
  { value: "grid", label: "Grid view", Icon: LayoutGrid },
  { value: "list", label: "List view", Icon: List },
]);

/** The icon beside a group's label, by its accent (groupAccent).
 * @type {Readonly<Record<string, import("lucide-react").LucideIcon>>} */
const GROUP_ICONS = Object.freeze({
  shared: Users,
  device: HardDrive,
  items: UserRound,
  date: CalendarDays,
});

/** A group's heading: a disclosure button that folds the group's rows, with
 * its label and how many of its rows have loaded, which stay when folded. A
 * Project group links to its Project beside the button. The accent (a bar,
 * a tint and the label's color) helps the eye; the label names the group.
 * @param {{
 *   labelId: string;
 *   listId: string;
 *   section: LibrarySection;
 *   folded: boolean;
 *   onToggle: (key: string) => void;
 *   onOpenProject: (projectId: string) => void;
 * }} props */
function GroupHeading({ labelId, listId, section, folded, onToggle, onOpenProject }) {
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

/** One section per group, or one unlabeled list. Each list is named for its
 * group, or "Pages". `children(section, name, list)` draws a section's list;
 * `list` holds its `id` and whether it is `folded`, when it draws nothing
 * but the empty, hidden list its heading controls.
 * @param {{
 *   sections: readonly LibrarySection[];
 *   folded: readonly string[];
 *   onToggle: (key: string) => void;
 *   onOpenProject: (projectId: string) => void;
 *   children: (section: LibrarySection, name: string, list: LibraryListInfo) => import("react").ReactNode;
 * }} props */
function Sections({ sections, folded, onToggle, onOpenProject, children }) {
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

/** Where a row comes from, in the Source column. A row only this browser
 * holds says "On this device", unless its group heading already does.
 * @param {{
 *   row: LibraryRow;
 *   grouping: LibraryGroup;
 *   onOpenProject: (projectId: string) => void;
 * }} props */
function Source({ row, grouping, onOpenProject }) {
  if (row.local && grouping)
    return (
      <span className="index-row-none" aria-hidden="true">
        —
      </span>
    );
  if (row.local) return <span className="index-row-local">{DEVICE_GROUP.label}</span>;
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

/** List mode: Name, Source and Last activity columns, and a Copy link
 * action. The column labels are visual only; each cell names itself to
 * assistive tech. The Name link covers the row; the Project label and Copy
 * link sit above it as their own targets. Grouped by Project, the group
 * heading names each row's source, so the Source column goes.
 * @param {LibraryRowsProps} props */
function PageList({
  sections,
  grouping,
  folded,
  onToggle,
  busy,
  now,
  onOpen,
  onOpenProject,
  onCopyLink,
  onWarm,
}) {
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
        <span />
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
                  <div className="index-cell-actions">
                    <button
                      type="button"
                      className="icon-button index-row-action"
                      aria-label={`Copy link to ${row.title}`}
                      title="Copy link"
                      onClick={() => onCopyLink(row.id, row.href)}
                    >
                      <Copy size={16} aria-hidden="true" />
                    </button>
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

/** A shared row's place from the device cache (pageRow `held`): the shape
 * of a row with nothing in it, hidden from assistive tech, until the server
 * lists the row again or drops it. It names nothing and opens nothing.
 * @param {{ source: boolean }} props */
function HeldRow({ source }) {
  return (
    <li className="index-row index-page-row index-row-held" aria-hidden="true">
      <div className="index-cell-name">
        <FileText className="index-row-icon" size={19} aria-hidden="true" />
        <span className="index-row-link">{" "}</span>
      </div>
      {source && <div className="index-cell-source" />}
      <div className="index-cell-updated" />
      <div className="index-cell-actions" />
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
export const FIRST_SCREEN_CARDS = 5;

/** @param {LibraryRowsProps} props */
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
}) {
  // The order batches top up in (page-cards.mjs): the cards as shown, which
  // leaves out a folded group's.
  useEffect(
    () =>
      cards.arrange(
        sections.flatMap((section) =>
          folded.includes(section.key) ? [] : section.rows.map(asCardRow),
        ),
      ),
    [cards, sections, folded],
  );
  // The first-screen cards, whose images load first. A held slot has no
  // image, so it takes no place among them.
  const first = useMemo(
    () =>
      new Set(
        sections
          .flatMap((section) => (folded.includes(section.key) ? [] : section.rows))
          .filter((row) => !row.held)
          .slice(0, FIRST_SCREEN_CARDS)
          .map((row) => row.id),
      ),
    [sections, folded],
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
                onOpen={onOpen}
                onWarm={onWarm}
                priority={first.has(row.id)}
              />
            ))}
          </ul>
        )}
      </Sections>
    </div>
  );
}

/** One grid card. A row the server listed asks for its card once it nears
 * the viewport; a row only this browser holds has none to ask for. A listed
 * row of the account's own Page offers its loaded card images to the shrink
 * pass; the Page host still decides whether it may upload.
 * @param {{
 *   row: LibraryRow;
 *   cards: PageCards;
 *   shrink?: CardShrinkOffers | null;
 *   onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
 *   onWarm?: () => void;
 *   priority: boolean;
 * }} props */
function GridCard({ row, cards, shrink, onOpen, onWarm, priority }) {
  /** @type {import("react").RefObject<HTMLLIElement | null>} */
  const element = useRef(null);
  const cardRow = asCardRow(row);
  const key = cardKeyOf(cardRow);
  const listed = !row.local && !row.held;
  const owned = listed && !row.shared;
  const onImageLoaded = useMemo(
    () =>
      owned && shrink
        ? /** @param {CardImageRef} image @param {number} width @param {number} height */ (
            image,
            width,
            height,
          ) => shrink.offer(row.id, image, width, height)
        : undefined,
    [owned, shrink, row.id],
  );
  useEffect(
    () => (listed ? cards.observe(element.current, cardRow) : undefined),
    // `row` is read when the key changes; its other fields don't change the ask.
    [cards, key, listed],
  );
  const state = useStore(cards.store, (current) => current.get(key) ?? IDLE_CARD);
  const card = /** @type {PageCardData | null} */ (drawnCard(state));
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
