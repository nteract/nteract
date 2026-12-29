export const EXPANDED_STATE_KEY = "pagesExpanded";
/** Fired on the window when a link within the open document is in the
 * address. The embed of a view or image it names opens, and any other overlay
 * closes (viewer/expanded-history.ts). History only gained an entry, so this
 * is no popstate. */
export const FOCUS_LINK_EVENT = "pages:focus-link";
export type FocusKind = "view" | "image";
export type FocusTarget = {
  readonly kind: FocusKind;
  readonly id: string;
};
export const FOCUS_PARAMS = Object.freeze(["view", "image"] as const);

export type LibrarySort = "activity" | "title";
export type LibrarySortEntry = {
  readonly value: LibrarySort;
  readonly label: string;
  readonly dated: boolean;
};
export type LibraryAccess = null | "owned" | "shared";
export type LibraryGroup = null | "project" | "date";
export type LibraryView = {
  readonly query: string;
  readonly access: LibraryAccess;
  readonly sort: LibrarySort;
  readonly projectId: string | null;
  readonly group: LibraryGroup;
};
export type LibraryViewInput = {
  query?: unknown;
  access?: unknown;
  sort?: unknown;
  projectId?: unknown;
  group?: unknown;
};
export type LibraryRequest = {
  readonly query: string;
  readonly access: LibraryAccess;
  readonly sort: LibrarySort;
  readonly projectId: string | null;
};
export type InboxView = "waiting" | "unread" | "open" | "resolved";
/**
 * A Project's address, `/project/<id>[/<slug>]`. It shows the Project's
 * listing (`document: false`, with the listing's view), or the Project's own
 * content as a document (`document: true`), by isProjectDocumentAddress.
 * `path` is the canonical address without the slug.
 */
export type ProjectRoute = {
  kind: "project";
  projectId: string;
  path: string;
  slug: string | null;
} & ({ document: true } | { document: false; library: LibraryView });
export type PageRoute =
  | { kind: "inbox"; inbox: InboxView; path: string }
  | { kind: "trash"; path: string }
  | ProjectRoute
  | { kind: "page"; pageId: string; path: string; slug: string | null }
  | { kind: "home"; library: LibraryView; path: string }
  | { kind: "missing" };
export type HistoryLike = {
  readonly state?: unknown;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  pushState(data: unknown, unused: string, url?: string | URL | null): void;
};
export type LocationLike = {
  readonly pathname: string;
  readonly search: string;
  readonly hash?: string;
  readonly href?: string;
};
export type ScrollEntry = { path: string; y: number };
export type WriteRouteOptions = {
  replace?: boolean;
  state?: Record<string, unknown> | null;
  history?: HistoryLike;
  location?: LocationLike;
  scrollY?: number;
};
export type WritePageRouteOptions = WriteRouteOptions & {
  anchor?: string | null;
  slug?: string | null;
  thread?: string | null;
  focus?: FocusTarget | null;
};
export type PageListingLike = {
  page_id: string;
  pending?: boolean;
  registered?: boolean;
  owned?: boolean;
};

export const pageIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const isPageId = (id: unknown): id is string =>
  typeof id === "string" && pageIdPattern.test(id);

/**
 * A Page link may carry a slug after its id, `/p/<id>/<slug>`, which names
 * nothing: the id alone finds and authorizes the Page. The slug gives a
 * reader and a link preview words to show (pageSlugWords) for a Page its
 * unfurler can't read. Every link Pages builds for a Page whose title it has
 * carries the title's slug (pageTitleSlug, pageLinkPath), in the app, in
 * tool results and in the open Page's address; a link with an older or
 * hand-typed slug opens the same Page. Grammar: 1 to 80 of
 * `A-Z a-z 0-9 _ -`, at least one letter or digit, and not `view` in any case. No dot, so a file route under `/p/<id>/`
 * (`meta.json`, `card.json`) never reads as one, and nothing that needs
 * percent-encoding, so the address shows it as typed. Anything else after
 * the id is not a Page route.
 */
const pageSlugPattern = /^[A-Za-z0-9_-]{1,80}$/;
const RESERVED_SLUGS = new Set(["view"]);

export const isPageSlug = (slug: unknown): slug is string =>
  typeof slug === "string" &&
  pageSlugPattern.test(slug) &&
  /[A-Za-z0-9]/.test(slug) &&
  !RESERVED_SLUGS.has(slug.toLowerCase());

/**
 * A slug as words: `-` and `_` become spaces, runs of spaces collapse to
 * one, and the ends are trimmed. "My-Dashboard" reads "My Dashboard".
 */
export const pageSlugWords = (slug: string): string => slug.replace(/[-_]+/g, " ").trim();

const PAGE_SLUG_MAX = 80;
/** How far back from the cap a long slug looks for a `-` to end at. */
const PAGE_SLUG_BOUNDARY_WINDOW = 24;

/**
 * The slug for a Page titled `title`, or null when the title gives none.
 * Accents come off (NFKD, then combining marks dropped: "Café" is "Cafe"),
 * letter case stays as typed, and every run of anything else outside
 * `A-Z a-z 0-9` becomes one `-`, trimmed from both ends. A slug over 80
 * characters ends at the last `-` within the final stretch before the cap,
 * or at the cap when there is none. A title with no Latin letter or digit,
 * an empty one and one that reads `view` give null (isPageSlug). There is no
 * transliteration: a title in another script gives null.
 */
export function pageTitleSlug(title: unknown): string | null {
  if (typeof title !== "string") return null;
  let slug = title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length > PAGE_SLUG_MAX) {
    const cut = slug.slice(0, PAGE_SLUG_MAX);
    const boundary = cut.lastIndexOf("-");
    slug =
      slug[PAGE_SLUG_MAX] === "-"
        ? cut
        : boundary >= PAGE_SLUG_MAX - PAGE_SLUG_BOUNDARY_WINDOW
          ? cut.slice(0, boundary)
          : cut;
    slug = slug.replace(/-+$/, "");
  }
  return isPageSlug(slug) ? slug : null;
}

/**
 * A Page's address, with `slug` after its id when one is given.
 */
export function pagePath(id: string | null | undefined, slug: string | null = null): string {
  if (!pageIdPattern.test(id ?? "")) throw Error("Invalid Page ID");
  if (slug === null) return `/p/${id}`;
  if (!isPageSlug(slug)) throw Error("Invalid Page slug");
  return `/p/${id}/${slug}`;
}

/**
 * The address a link to `page` (`{ page_id, title }`) carries: its title's
 * slug after the id when the title gives one, else `/p/<id>`.
 */
export const pageLinkPath = (page: { page_id: string; title?: string | null }): string =>
  pagePath(page.page_id, pageTitleSlug(page.title));

/**
 * The full URL of a link to `page` (`{ page_id, title }`) at `origin`. A
 * caller without the title passes none and gets `/p/<id>`.
 */
export const pageUrl = (
  origin: string | URL,
  page: { page_id: string; title?: string | null },
): string => new URL(pageLinkPath(page), origin).href;

/**
 * The full URL that opens comment thread `threadId` on `page` (`?thread=`,
 * which shownThread reads).
 */
export const pageThreadUrl = (
  origin: string | URL,
  page: { page_id: string; title?: string | null },
  threadId: string,
): string => `${pageUrl(origin, page)}?thread=${encodeURIComponent(threadId)}`;

export const projectIdPattern =
  /^prj_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The library's `project` for the Pages in no Project (list_pages'
 * `project_id: "none"`). No Project ID spells it.
 */
export const NO_PROJECT = "none";

export const isProjectId = (id: unknown): id is string =>
  typeof id === "string" && projectIdPattern.test(id);

/**
 * A Project's address, with `slug` after its id when one is given. It shows
 * the Project's listing; projectDocumentPath opens its content.
 */
export function projectPath(id: string, slug: string | null = null): string {
  if (!isProjectId(id)) throw Error("Invalid Project ID");
  if (slug === null) return `/project/${id}`;
  if (!isPageSlug(slug)) throw Error("Invalid Project slug");
  return `/project/${id}/${slug}`;
}

/** The search parameter that asks a Project's address for its document. */
export const PROJECT_DOCUMENT_PARAM = "doc";

/**
 * The address that opens a Project's own content as a document: its address
 * with `?doc=1`.
 */
export const projectDocumentPath = (id: string, slug: string | null = null): string =>
  `${projectPath(id, slug)}?${PROJECT_DOCUMENT_PARAM}=1`;

/**
 * Whether a Project's address asks for its document rather than its listing:
 * it carries `doc`, a comment thread (`thread`), a view or image to open
 * (FOCUS_PARAMS), or a fragment, which names a heading in the content. A link
 * to a thread, a view or a heading therefore needs no `doc`.
 */
export const isProjectDocumentAddress = (url: URL): boolean =>
  url.searchParams.has(PROJECT_DOCUMENT_PARAM) ||
  ["thread", ...FOCUS_PARAMS].some((param) => !!url.searchParams.get(param)) ||
  url.hash.length > 1;

/**
 * The address a link to `project` (`{ project_id, title }`) carries: its
 * title's slug after the id when the title gives one, else `/project/<id>`.
 */
export const projectLinkPath = (project: { project_id: string; title?: string | null }): string =>
  projectPath(project.project_id, pageTitleSlug(project.title));

/**
 * The full URL of a link to `project` (`{ project_id, title }`) at `origin`. A
 * caller without the title passes none and gets `/project/<id>`.
 */
export const projectUrl = (
  origin: string | URL,
  project: { project_id: string; title?: string | null },
): string => new URL(projectLinkPath(project), origin).href;

/**
 * The full URL that opens comment thread `threadId` on `project` (`?thread=`,
 * which shownThread reads).
 */
export const projectThreadUrl = (
  origin: string | URL,
  project: { project_id: string; title?: string | null },
  threadId: string,
): string => `${projectUrl(origin, project)}?thread=${encodeURIComponent(threadId)}`;

// The Pages library lists what the account can open, at / and, for one
// Project's Pages, at the Project's address. It keeps its view in the address
// (below) so Back, a reload and a shared link reproduce it.
/** list_pages accepts a query of at most this many UTF-16 code units. */
export const PAGES_QUERY_MAX = 200;
/**
 * Cut `value` to at most PAGES_QUERY_MAX UTF-16 code units, by code point:
 * a cut never keeps half of a surrogate pair, and a lone high surrogate at
 * the end (a pair something else already split) is dropped. The search box
 * stores this, so what it shows is what a search sends.
 */
export function clampPagesQuery(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  let end = Math.min(text.length, PAGES_QUERY_MAX);
  // A high surrogate just before the cut either starts a pair the cut splits
  // or has already lost its partner; drop it either way.
  const unit = end > 0 ? text.charCodeAt(end - 1) : 0;
  if (unit >= 0xd800 && unit <= 0xdbff) end--;
  return end === text.length ? text : text.slice(0, end);
}
/**
 * The one rule for a library search, wherever it comes from (the search box,
 * the address, a request): trimmed, then clamped by clampPagesQuery.
 */
export function normalizePagesQuery(value: unknown): string {
  return clampPagesQuery(typeof value === "string" ? value.trim() : "").trimEnd();
}
/**
 * Whether a query carries at least one searchable letter or digit (matching
 * FTS5's tokenizer so punctuation-only input like `"` doesn't run as empty).
 */
export const hasSearchableChar = (text: unknown): boolean =>
  typeof text === "string" && /[\p{L}\p{N}]/u.test(text);
/**
 * The library's sort orders, list_pages' `sort` values. The first is the
 * default. `dated` orders rows newest first by the time the date groups read
 * (list_pages' activity key, activityAt in viewer/listing.ts), which
 * grouping by date needs. A new order is one entry here.
 */
export const LIBRARY_SORTS = Object.freeze([
  Object.freeze({ value: "activity" as const, label: "Last activity", dated: true }),
  Object.freeze({ value: "title" as const, label: "Title", dated: false }),
] as const satisfies readonly LibrarySortEntry[]);
/**
 * The library's tabs: list_pages' `access`, null for everything.
 */
export const LIBRARY_ACCESS: readonly LibraryAccess[] = Object.freeze([null, "owned", "shared"]);
/**
 * How the library groups the rows it has loaded; null shows one list.
 */
export const LIBRARY_GROUPS: readonly LibraryGroup[] = Object.freeze([null, "project", "date"]);

export const LIBRARY_DEFAULTS: LibraryView = Object.freeze({
  query: "",
  access: null,
  sort: LIBRARY_SORTS[0].value,
  projectId: null,
  group: "date",
});
/**
 * Whether `group` applies under `sort`: date groups need a dated order.
 */
export const groupApplies = (group: unknown, sort: unknown): boolean =>
  group !== "date" || LIBRARY_SORTS.some((entry) => entry.value === sort && entry.dated);
/**
 * The library's default grouping under `sort` (omitted from the address).
 */
export const defaultLibraryGroup = (sort: unknown): LibraryGroup =>
  groupApplies(LIBRARY_DEFAULTS.group, sort) ? LIBRARY_DEFAULTS.group : null;

/**
 * The one rule for the library's view, wherever it comes from (the address,
 * a control, a request). Unknown values fall back to the defaults.
 * - A Project filter takes no access filter. A Project holds only its
 *   owner's Pages: to its owner they are owned, and to a member they are
 *   shared, so either filter would hide them from one of the two. The shared
 *   tab takes no Project: list_pages refuses `access: "shared"` with
 *   `project_id`.
 * - NO_PROJECT in a Project's place lists the Pages in no Project, which are
 *   the account's own (`access: "owned"`).
 * - Date groups need a dated sort; under any other the rows show ungrouped.
 */
export function normalizeLibraryView(input: LibraryViewInput | null = {}): LibraryView {
  const value = input ?? {};
  const sort =
    LIBRARY_SORTS.find((entry) => entry.value === value.sort)?.value ?? LIBRARY_DEFAULTS.sort;
  const access = LIBRARY_ACCESS.find((entry) => entry === value.access) ?? null;
  const projectId =
    access !== "shared" && (isProjectId(value.projectId) || value.projectId === NO_PROJECT)
      ? value.projectId
      : null;
  const matchedGroup = LIBRARY_GROUPS.find((entry) => entry === value.group);
  const requested =
    value.group === null || value.group === "none"
      ? null
      : matchedGroup !== undefined
        ? matchedGroup
        : LIBRARY_DEFAULTS.group;
  const group = groupApplies(requested, sort) ? requested : null;
  return Object.freeze({
    query: normalizePagesQuery(value.query),
    access: projectId === NO_PROJECT ? "owned" : projectId ? null : access,
    sort,
    projectId,
    group,
  });
}
/**
 * The part of a library view a list_pages request reads.
 */
export function libraryRequest(view?: LibraryViewInput | null): LibraryRequest {
  const { query, access, sort, projectId } = normalizeLibraryView(view);
  return Object.freeze({ query, access, sort, projectId });
}
/**
 * Whether two library requests list the same rows.
 */
export const sameLibraryRequest = (
  a: Partial<LibraryRequest> | null | undefined,
  b: Partial<LibraryRequest> | null | undefined,
): boolean =>
  a?.query === b?.query &&
  a?.access === b?.access &&
  a?.sort === b?.sort &&
  a?.projectId === b?.projectId;

/**
 * Whether two library views show the same thing: the same request and the
 * same grouping.
 */
export const sameLibraryView = (
  a: LibraryViewInput | null | undefined,
  b: LibraryViewInput | null | undefined,
): boolean => {
  const left = normalizeLibraryView(a);
  const right = normalizeLibraryView(b);
  return sameLibraryRequest(left, right) && left.group === right.group;
};

/**
 * A library view read from an address's search: `q`, `show` (owned or
 * shared), `sort` (title), `group` (none, project or date) and `project`.
 * `projectId` is the Project a Project's address names: the view is that
 * Project's listing, whatever `show` and `project` say.
 */
export const readLibraryView = (
  search: URLSearchParams,
  projectId: string | null = null,
): LibraryView =>
  normalizeLibraryView({
    query: search.get("q"),
    access: projectId ? null : search.get("show"),
    sort: search.get("sort"),
    group: search.has("group") ? search.get("group") : undefined,
    projectId: projectId ?? search.get("project"),
  });

/**
 * The library's address for `view`: a Project's listing is at the Project's
 * address (projectPath, with `slug` when given), every other view at `/`.
 * The rest of the view is the search. Defaults are left out, so Home is `/`
 * and a Project's listing is its bare address.
 */
export function libraryPath(
  view: LibraryViewInput | null = LIBRARY_DEFAULTS,
  slug: string | null = null,
): string {
  const current = normalizeLibraryView(view);
  const base = isProjectId(current.projectId) ? projectPath(current.projectId, slug) : "/";
  // Built on URL alone: the head script (theme.js) reads routes before
  // anything else loads, where URLSearchParams may not be a global.
  const url = new URL(base, "https://pages.invalid");
  const search = url.searchParams;
  if (current.query) search.set("q", current.query);
  if (current.access) search.set("show", current.access);
  if (current.sort !== LIBRARY_DEFAULTS.sort) search.set("sort", current.sort);
  if (current.group !== defaultLibraryGroup(current.sort))
    search.set("group", current.group ?? "none");
  if (current.projectId === NO_PROJECT) search.set("project", NO_PROJECT);
  return `${base}${url.search}`;
}

/**
 * Whether `view` shows Home: no search, access filter or Project filter.
 * Home has its own sort and groups by date under a dated sort, so the view's
 * sort and grouping don't decide it. Shared by the app shell header
 * (`main.tsx`) and `Library.tsx` so header chrome and Home body always stay
 * in lockstep.
 */
export function isPlainHomeLibrary(view: LibraryView): boolean {
  return !view.query && view.access === null && view.projectId === null;
}

// The comment inbox (viewer/Inbox.tsx): the account's comment threads across
// Pages. Its view is list_comment_inbox's `view`, kept in the address as
// `view`; the default, waiting (the threads the library's Inbox badge
// counts), is the bare path.
export const INBOX_PATH = "/inbox";
/**
 * The inbox's views. The first is the default.
 */
export const INBOX_VIEWS = Object.freeze([
  "waiting",
  "unread",
  "open",
  "resolved",
] as const satisfies readonly InboxView[]);
/**
 * The one rule for the inbox's view: unknown values fall back to waiting.
 */
export const normalizeInboxView = (value: unknown): InboxView =>
  INBOX_VIEWS.find((entry) => entry === value) ?? INBOX_VIEWS[0];
/**
 * /inbox with `view` in its search, or bare for the default.
 */
export const inboxPath = (view: unknown = INBOX_VIEWS[0]): string => {
  const current = normalizeInboxView(view);
  return current === INBOX_VIEWS[0] ? INBOX_PATH : `${INBOX_PATH}?view=${current}`;
};
// Trash (viewer/TrashView.tsx): the account's own trashed Pages. It has no
// view to keep, so its address is the bare path.
export const TRASH_PATH = "/trash";
/**
 * The inbox and Trash: screens of their own that keep no library view.
 */
export const isIndexRoute = (
  route: PageRoute | null | undefined,
): route is Extract<PageRoute, { kind: "inbox" | "trash" }> =>
  route?.kind === "inbox" || route?.kind === "trash";
export type LibraryRoute =
  | Extract<PageRoute, { kind: "home" }>
  | Extract<ProjectRoute, { document: false }>;
/**
 * The addresses of the Pages library: `/` and a Project's listing.
 */
export const isLibraryRoute = (route: PageRoute | null | undefined): route is LibraryRoute =>
  route?.kind === "home" || (route?.kind === "project" && !route.document);
/**
 * A Project's document address: its own content, opened as a document.
 */
export const isProjectDocumentRoute = (
  route: PageRoute | null | undefined,
): route is Extract<ProjectRoute, { document: true }> =>
  route?.kind === "project" && route.document;

/** A Project's listing route, for `library`, a view of that Project. */
const projectListingRoute = (
  projectId: string,
  slug: string | null,
  library: LibraryView,
): ProjectRoute => ({
  kind: "project",
  projectId,
  path: libraryPath(library),
  slug,
  document: false,
  library,
});

/**
 * What an address shows. Three alias addresses read as the library that
 * covers them, so links to them open: `/pages` is `/` with the same
 * search, `/projects` is `/`, and a `project=<id>` in the library's search is
 * that Project's listing. `path` is then the address that replaces them.
 */
export function readPageRoute(input: string | URL): PageRoute {
  const url = new URL(input, "https://pages.invalid");
  if (/^\/inbox\/?$/.test(url.pathname)) {
    const inbox = normalizeInboxView(url.searchParams.get("view"));
    return { kind: "inbox", inbox, path: inboxPath(inbox) };
  }
  if (/^\/trash\/?$/.test(url.pathname)) return { kind: "trash", path: TRASH_PATH };
  if (/^\/projects\/?$/.test(url.pathname))
    return { kind: "home", library: LIBRARY_DEFAULTS, path: "/" };
  const project = /^\/project\/([^/]+)(?:\/([^/]+))?\/?$/.exec(url.pathname);
  if (project) {
    const slug = project[2] ?? null;
    if (!isProjectId(project[1]) || (slug !== null && !isPageSlug(slug)))
      return { kind: "missing" };
    if (isProjectDocumentAddress(url))
      return {
        kind: "project",
        projectId: project[1],
        path: projectDocumentPath(project[1]),
        slug,
        document: true,
      };
    return projectListingRoute(project[1], slug, readLibraryView(url.searchParams, project[1]));
  }
  // `path` is the Page's canonical address, without the slug; `slug` is the
  // one the address carries (isPageSlug), or null.
  const match = /^\/p\/([^/]+)(?:\/([^/]+))?\/?$/.exec(url.pathname);
  const legacy = url.pathname === "/" && url.searchParams.has("page");
  const id = match?.[1] ?? (legacy ? url.searchParams.get("page") : null);
  if (id !== null) {
    const slug = match?.[2] ?? null;
    if (!pageIdPattern.test(id) || (slug !== null && !isPageSlug(slug))) return { kind: "missing" };
    return { kind: "page", pageId: id, path: pagePath(id), slug };
  }
  // `/pages` is Home's alias. viewer/main.tsx goes there after sign-out, and
  // worker/sign-in-failure.ts and worker/authsu-signin.ts link to it.
  if (url.pathname !== "/" && !/^\/pages\/?$/.test(url.pathname)) return { kind: "missing" };
  const library = readLibraryView(url.searchParams);
  if (isProjectId(library.projectId)) return projectListingRoute(library.projectId, null, library);
  return { kind: "home", library, path: libraryPath(library) };
}

/**
 * The path a "Copy link" action copies for Page or Project `id`, with `href`
 * the address showing now and `title` the document's title when the caller has
 * it. The link carries the title's slug (pageTitleSlug). When the title gives
 * none, or no title is passed, it keeps the slug the address shows for that
 * same Page or Project, read through readPageRoute; with neither it is the bare
 * `/p/<id>` or `/project/<id>` path. Either way the slug is one isPageSlug
 * admits.
 */
export function copyLinkPath(
  id: string,
  href: string = globalThis.location?.href,
  title: string | null = null,
): string {
  const slug = pageTitleSlug(title) ?? shownSlug(id, href);
  return isProjectId(id) ? projectPath(id, slug) : pagePath(id, slug);
}

/**
 * The thread `href` opens on Page or Project `id` (`?thread=`), or null when
 * it names none or shows something else. Like a heading fragment, it names
 * what the visit opened; a canonical path and its copied link never carry it.
 */
export function shownThread(id: string, href: string = globalThis.location?.href): string | null {
  if (!href) return null;
  const url = new URL(href, "https://pages.invalid");
  const route = readPageRoute(url.href);
  const thread = url.searchParams.get("thread");
  if (!thread) return null;
  return (route.kind === "page" && route.pageId === id) ||
    (route.kind === "project" && route.projectId === id)
    ? thread
    : null;
}

const FOCUS_RESERVED = new Set(["constructor", "prototype", "__proto__"]);
const FOCUS_PATTERNS: Readonly<Record<FocusKind, RegExp>> = Object.freeze({
  view: /^[a-z][a-z0-9_-]{0,63}$/,
  image: /^[a-f0-9]{64}$/,
});

function validFocusId(kind: FocusKind, value: string | null): value is string {
  return (
    typeof value === "string" && FOCUS_PATTERNS[kind].test(value) && !FOCUS_RESERVED.has(value)
  );
}

/**
 * The expanded or focused item `href` names (`?view=` or `?image=`) on a Page or Project route, or null when none is valid.
 */
export function readFocusParam(href: string = globalThis.location?.href): FocusTarget | null {
  if (!href) return null;
  const url = new URL(href, "https://pages.invalid");
  const route = readPageRoute(url.href);
  if (route.kind !== "page" && route.kind !== "project") return null;
  for (const kind of FOCUS_PARAMS) {
    const value = url.searchParams.get(kind);
    if (validFocusId(kind, value)) return { kind, id: value };
  }
  return null;
}

/**
 * The Page or Project whose document `href` opens, or null: a Project's
 * listing opens none.
 */
export function focusDocumentId(href: string): string | null {
  const route = readPageRoute(href);
  if (route.kind === "page") return route.pageId;
  if (isProjectDocumentRoute(route)) return route.projectId;
  return null;
}

/**
 * The focused item `href` opens on Page or Project `id`, or null when `href`
 * names none or shows a different document.
 */
export function shownFocus(
  id: string,
  href: string = globalThis.location?.href,
): FocusTarget | null {
  if (!href) return null;
  return focusDocumentId(href) === id ? readFocusParam(href) : null;
}

/**
 * Return `href`'s relative URL (`pathname + search + hash`) with any existing
 * focus query param replaced by `focus` (or removed when `focus` is null).
 */
export function focusUrl(href: string, focus: FocusTarget | null): string {
  const url = new URL(href, "https://pages.invalid");
  for (const param of FOCUS_PARAMS) url.searchParams.delete(param);
  if (focus && validFocusId(focus.kind, focus.id)) url.searchParams.set(focus.kind, focus.id);
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The slug address `href` shows for Page or Project `id`, or null when it
 * shows none or shows something else.
 */
function shownSlug(id: string, href: string | undefined): string | null {
  const shown = href ? readPageRoute(href) : null;
  if (shown?.kind === "page" && shown.pageId === id) return shown.slug;
  if (shown?.kind === "project" && shown.projectId === id) return shown.slug;
  return null;
}

// Modified and auxiliary clicks retain normal browser link behavior.

export function isPlainNavigation(event: {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  );
}

/**
 * The fragment that names heading anchor `anchor`.
 */
export const anchorFragment = (anchor: string | null | undefined): string =>
  anchor ? `#${encodeURIComponent(anchor)}` : "";

/**
 * Show Page or Project `id`'s document in the address (`/` for none). A
 * Project's is projectDocumentPath, so a reload opens the document again and
 * not the Project's listing. `anchor` names a
 * heading to add as the fragment. Without one, a replace keeps the current
 * fragment: it rewrites the same visit's address into canonical form, and a
 * heading link that opened the Page still names its heading. `thread` names
 * a comment thread to open, as `?thread=`; a replace without one keeps the
 * thread the address shows for the same Page, as it keeps the fragment.
 * `slug` is the Page's slug when the caller knows its title (pageTitleSlug);
 * without one, a replace keeps the slug the address shows for the same Page,
 * until the open Page's title gives its own (viewer/address-slug.ts). A push
 * is a new visit and starts with no fragment, thread or shown slug unless
 * given.
 */
export function writePageRoute(id: string | null | undefined, options: WritePageRouteOptions = {}) {
  const {
    anchor = null,
    slug: given = null,
    thread: givenThread = null,
    focus: givenFocus,
    location = globalThis.location,
    ...rest
  } = options;
  const slug = id ? (given ?? (rest.replace ? shownSlug(id, location?.href) : null)) : null;
  const thread = id
    ? (givenThread ?? (rest.replace ? shownThread(id, location?.href) : null))
    : null;
  const focus = id
    ? givenFocus !== undefined
      ? givenFocus
      : rest.replace
        ? shownFocus(id, location?.href)
        : null
    : null;
  const queryParts: string[] = [];
  if (id && isProjectId(id)) queryParts.push(`${PROJECT_DOCUMENT_PARAM}=1`);
  if (thread) queryParts.push(`thread=${encodeURIComponent(thread)}`);
  if (focus && validFocusId(focus.kind, focus.id))
    queryParts.push(`${focus.kind}=${encodeURIComponent(focus.id)}`);
  const search = queryParts.length ? `?${queryParts.join("&")}` : "";
  const path = id
    ? isProjectId(id)
      ? `${projectPath(id, slug)}${search}`
      : `${pagePath(id, slug)}${search}`
    : "/";
  const fragment = !id
    ? ""
    : anchor
      ? anchorFragment(anchor)
      : rest.replace
        ? (location?.hash ?? "")
        : "";
  const currentState = (rest.history ?? globalThis.history)?.state;
  const keepExpanded =
    rest.replace &&
    location?.href &&
    id &&
    focusDocumentId(location.href) === id &&
    currentState &&
    typeof currentState === "object" &&
    EXPANDED_STATE_KEY in currentState &&
    currentState[EXPANDED_STATE_KEY] === true;
  writeRoute(`${path}${fragment}`, {
    ...rest,
    location,
    state: { pageId: id ?? null, ...(keepExpanded && { [EXPANDED_STATE_KEY]: true }) },
  });
}

// A history entry's scroll position, in its state under SCROLL_STATE_KEY:
// `{ path, y }`, where `path` is the address (without fragment) it was
// measured at. The Page shown at an address swaps in place, so a position
// counts only for the address it was measured at, compared as sameScrollAddress
// does: a Page's slug names nothing, so the title's slug arriving in the
// address, or changing with a rename, keeps the position.
export const SCROLL_STATE_KEY = "scroll";

function readScrollState(state: unknown): ScrollEntry | null {
  if (!state || typeof state !== "object") return null;
  const saved = (state as Record<string, unknown>)[SCROLL_STATE_KEY];
  if (!saved || typeof saved !== "object") return null;
  const entry = saved as { path?: unknown; y?: unknown };
  return typeof entry.path === "string" && typeof entry.y === "number" && Number.isFinite(entry.y)
    ? { path: entry.path, y: entry.y }
    : null;
}

/**
 * The part of `path` (pathname and search) a scroll position belongs to: a
 * Page or Project route's canonical path, which tells a Project's document
 * from its listing and one view of the listing from another, or `path` itself
 * for any other route.
 */
const scrollAddress = (path: string): string => {
  const route = readPageRoute(path);
  return route.kind === "page" || route.kind === "project" ? route.path : path;
};
/**
 * Whether a position measured at `a` counts at `b`.
 */
export const sameScrollAddress = (a: unknown, b: unknown): boolean =>
  typeof a === "string" && typeof b === "string" && scrollAddress(a) === scrollAddress(b);

/**
 * Record scroll position `y` in the current history entry.
 */
export function rememberScroll(
  y: unknown,
  {
    history = globalThis.history,
    location = globalThis.location,
  }: { history?: HistoryLike; location?: LocationLike } = {},
) {
  if (typeof y !== "number" || !Number.isFinite(y)) return;
  const path = `${location.pathname}${location.search}`;
  const saved = readScrollState(history.state);
  if (saved?.path === path && saved.y === y) return;
  const currentState =
    history.state && typeof history.state === "object"
      ? (history.state as Record<string, unknown>)
      : null;
  history.replaceState({ ...currentState, [SCROLL_STATE_KEY]: { path, y } }, "");
}

/**
 * The scroll position recorded for the current history entry, or null.
 */
export function savedScroll({
  history = globalThis.history,
  location = globalThis.location,
}: { history?: HistoryLike; location?: LocationLike } = {}): number | null {
  const saved = readScrollState(history.state);
  return saved && sameScrollAddress(saved.path, `${location.pathname}${location.search}`)
    ? saved.y
    : null;
}

/**
 * Push (or replace) `path` unless the address already shows it. A push first
 * records the current scroll position in the entry it leaves, so Back can
 * return to it, and starts the new entry without one. A replace keeps the
 * entry's position while the address (without fragment) stays the same, by
 * sameScrollAddress.
 */
// Where the Page's scroll position is read from. The window by default; the
// viewer names the Page's own scroll box where it has one.
let scrollSource = (): number => globalThis.scrollY;
/** Read the position a push records for Back from `source`. */
export function readScrollFrom(source: () => number) {
  scrollSource = source;
}

export function writeRoute(
  path: string,
  {
    replace = false,
    state = null,
    history = globalThis.history,
    location = globalThis.location,
    scrollY = scrollSource(),
  }: WriteRouteOptions = {},
) {
  if (`${location.pathname}${location.search}${location.hash ?? ""}` === path) return;
  const saved = readScrollState(history.state);

  let next: Record<string, unknown> | null = state;
  if (next && SCROLL_STATE_KEY in next) {
    next = { ...next };
    delete next[SCROLL_STATE_KEY];
  }
  if (replace) {
    const url = new URL(path, "https://pages.invalid");
    if (saved && sameScrollAddress(saved.path, `${url.pathname}${url.search}`))
      next = { ...next, [SCROLL_STATE_KEY]: saved };
  } else rememberScroll(scrollY, { history, location });
  history[replace ? "replaceState" : "pushState"](next, "", path);
}

/**
 * Whether a local copy (viewer/local-catalog.ts listLocalPages) lists while
 * the server's list doesn't hold it: it has edits the host hasn't confirmed,
 * and it isn't known to be someone else's Page. The server's list is the
 * only evidence that this account can still open a shared Page, so a shared
 * copy lists where the server lists it. A draft that never reached the server
 * (`registered: false`) and a copy whose ownership is unknown (`owned`
 * absent) list as their pending edits say.
 */
export const unlistedCopyShows = (page: {
  pending?: unknown;
  registered?: unknown;
  owned?: unknown;
}): boolean => !!page.pending && (page.registered === false || page.owned !== false);

/**
 * The picker's Pages: the server's, then the local copies that list beside
 * them (unlistedCopyShows), or every local copy when the server's list
 * failed (`remote` null).
 */
export function mergePageListings<R extends { page_id: string }, L extends PageListingLike>(
  remote: readonly R[] | null,
  local: readonly L[],
): (R | L)[] {
  const pages: Map<string, R | L> = new Map((remote ?? []).map((page) => [page.page_id, page]));
  for (const page of local) {
    if ((remote === null || unlistedCopyShows(page)) && !pages.has(page.page_id))
      pages.set(page.page_id, page);
  }
  return [...pages.values()];
}
