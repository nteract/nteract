import { onListingReturn } from "./listing-return.ts";
import { browserSessionResponse, sharingAccessResponse } from "./response-values.ts";
import "./tailwind.css";
import React, { Suspense, lazy, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { createRoot } from "react-dom/client";
import {
  Bot,
  ChevronDown,
  Download,
  FilePlus,
  FolderInput,
  Link,
  MessageSquare,
  Database,
  Plus,
  RotateCcw,
  Search,
  Type,
  Trash2,
  X,
} from "lucide-react";
import {
  clearPageProfiles,
  useCommentAuthorPictures,
  usePageProfiles,
} from "./comment-author-pictures.ts";
import { sharingAvailable } from "./sharing-access.ts";
import { CommentAuthorPictures, LiveProfiles, ViewerProfile } from "./ProfilePicture.tsx";
import { isUnansweredFailure, observeSignedOut, request, tool } from "./request.ts";
import {
  PAGE_RECONNECTING,
  reconnectingCopy,
  hidesSavedIndicator,
  isConnectionWarning,
  failureMessage,
  screenBanners,
  sessionAnswerNotice,
  sessionCheckBanner,
} from "./alerts.ts";
import { listLocalPages, markLocalPageTrashed, retireLocalPage } from "./local-catalog.ts";
import { recoveryDownloadAction } from "./recovery-capture.ts";
import type { PageMenuAction } from "./PageControls.tsx";
import {
  FOCUS_LINK_EVENT,
  INBOX_PATH,
  LIBRARY_DEFAULTS,
  PAGES_PATH,
  PROJECTS_PATH,
  TRASH_PATH,
  clampPagesQuery,
  inboxPath,
  isIndexRoute,
  isLibraryRoute,
  NO_PROJECT,
  isPlainHomeLibrary,
  libraryBase,
  libraryPath,
  copyLinkPath,
  pageTitleSlug,
  readPageRoute,
  savedScroll,
  shownThread,
  shownFocus,
  tablePath,
  writePageRoute,
  writeRoute,
  isPlainNavigation,
  mergePageListings,
} from "../shared/routes.ts";
import { brandTabTitle, readDeploymentBrand } from "./brand.ts";
import { maintainBrowserSession, signInHref } from "./browser-session.ts";
import { earlyConnectAnswer, requestSession, startPageDiscovery } from "./early-session.ts";
import { PagePreview } from "./PagePreview.tsx";
import { ScreenBoundary } from "./BlockBoundary.tsx";
import { BootPreview, visiblePreview } from "./boot-preview.ts";
import { followAppLinks } from "./app-links.ts";
import type { AppLink } from "./app-links.ts";
import { HeadingScroll } from "./heading-scroll.ts";
import { OpenHold } from "./open-hold.ts";
import { followTitleInAddress, sessionTitle } from "./address-slug.ts";
import { editorFor } from "./editor-focus.ts";
// The cold Page preview and the live editor share these prose rules.
import "./wordgard-prose.css";
import { moveOrigin } from "./container-dialog-machine.ts";
import { pageCreations, type PagePlacement } from "./page-create-machine.ts";
import { HomeListNav, InboxLink, Library } from "./Library.tsx";
import { groupAccent } from "./library-groups.ts";
import { InboxCount } from "./comment-inbox-count.ts";
import { InboxMarks } from "./comment-inbox-marks.ts";
import { listProjectPages, pageLocation, watchPageLocation } from "./projects.ts";
import {
  closeTrashedSessions,
  inTrash,
  moveToTrashError,
  purgeGrant,
  restorePage,
} from "./trash-core.ts";
import { listAllPages } from "./page-list.ts";
import { libraryDevice } from "./library-device-cache.ts";
import { listingCache, thumbnailView } from "./listing-cache.ts";
import { readDisplayMode } from "./display-mode.ts";
import { newPagePlace } from "./library-home.ts";
import { PageRefs } from "./page-refs.ts";
import { provideChitRefs } from "./chit-refs.ts";
import { CurrentPage, CurrentProject } from "./current-page.ts";
import { PickerWalk } from "./picker-walk.ts";
import { goToFacts } from "./go-to-facts.ts";
import { SignedOutRecovery } from "./signed-out-recovery.ts";
import { ProjectList } from "./project-list.ts";
import { quotaBanner, quotaUsage } from "./quota.ts";
import "./style.css";
import "./card-image.css";
import { BuildUpdate, BuildUpdateAction, buildMonitor, useBuildUpdate } from "./BuildUpdate.tsx";
import { formatRefused, sessionFormatStopped, trashArguments } from "./unopened-page.ts";
import { OpeningScreen, SessionGate } from "./SessionGate.tsx";
import { NO_ACCESS_INITIAL, noAccessRefusal, noAccessStep } from "./no-access.ts";
import { reloadGate } from "./build-freshness.ts";
import { EditorLoader } from "./editor-loader.ts";
import { editorStart, preloadWasm } from "./wasm-preload.ts";
import { SessionHost } from "./session-host.ts";
import { Store, useStore } from "./store.ts";
import { MOBILE_EDITOR_QUERY } from "./mobile-query.ts";
import { glideSettings, gridRequested, marginRequested } from "./feature-flags.ts";
import { writeDisplayMode } from "./display-mode.ts";
import { bootRenderPage, takeRenderRoute } from "./render-route.ts";
import { AccountMenu, displayAccountName, type MenuAccount, type Owner } from "./AccountMenu.tsx";
import {
  ShellDialogs,
  lazyDialog,
  projectFromReceipt,
  type ContainerDialog,
  type Project,
} from "./ShellDialogs.tsx";
import { WelcomeScreen } from "./WelcomeScreen.tsx";
import { useDismissibleDisclosure } from "./use-dismissible-disclosure.ts";
import { hasDocument, useDocumentPanels } from "./use-document-panels.ts";
import { useFollowMode } from "./use-follow-mode.ts";

import type { PageSession } from "./session.ts";
import type { InboxView, LibraryView, PageRoute } from "../shared/routes.ts";
import { readScrollFrom } from "../shared/routes.ts";
import { pageScrollTop } from "./page-scroller.ts";
import type { LibraryProps } from "./Library.tsx";
import type { CommentThread } from "./CommentsPanel.tsx";
import type { NoAccessState } from "./no-access.ts";

type ScreenKind = "home" | "pages" | "projects" | "inbox" | "trash" | "table";
type Visit = {
  kind: ScreenKind;
  principal: string | null;
  visit: number;
  library: LibraryView;
  inbox?: InboxView;
  tableId?: string;
  canWrite: boolean;
};
type ProjectState =
  | { name: "idle"; value: null }
  | { name: "ready"; value: Project }
  | { name: "loading"; projectId: string; value: null }
  | { name: "failed"; projectId: string; value: null; error: string };
type ProjectEvent =
  | { type: "reset"; value: Project | null }
  | { type: "load"; projectId: string }
  | { type: "loaded"; value: Project }
  | { type: "failed"; error: string };
/** Where Page `of` is. State outlives a session, so readers check `of`. */
type Placement = Awaited<ReturnType<typeof pageLocation>> & { of: string };
type Unopened = { pageId: string; principal: string };
type BrowserAccount = {
  identity: Owner | null;
  canWrite?: boolean;
  accountControls?: boolean;
  hasConnectedAgent?: boolean;
};

// Trash shares the library list's chunk (LibraryList.tsx).
const LazyTrashView = lazy(() =>
  import("./LibraryList.tsx").then((module) => ({ default: module.TrashView })),
);

/** Which live tables go with Pages in Trash (worker/table-tools.ts). */
const trashedTables: import("./trash.ts").AskTrashedTables = async (page_ids) => {
  const answer = await request("/api/tables/trash", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page_ids }),
  });
  return (answer as { pages: import("./trash.ts").TrashedTablesAnswer[] }).pages;
};

const loadStateScreens = () => import("./StateScreens.tsx");
const LazyRetiredPage = lazy(() =>
  loadStateScreens().then((module) => ({ default: module.RetiredPage })),
);
const LazyUnopenedPage = lazy(() =>
  loadStateScreens().then((module) => ({ default: module.UnopenedPage })),
);
const LazyNoAccess = lazy(() =>
  loadStateScreens().then((module) => ({ default: module.NoAccess })),
);
type FocusTarget = import("../shared/routes.ts").FocusTarget;
type HistoryMode = "push" | "replace" | "none";
type OpenOptions = {
  fromLibrary?: boolean;
  focus?: boolean;
  historyMode?: HistoryMode;
  nameIt?: boolean;
  projectId?: string | null;
  project?: Project | null;
  anchor?: string | null;
  slug?: string | null;
  thread?: string | null;
  /** The view or image to open maximized, as ?view= and ?image= do. */
  item?: FocusTarget | null;
};

// A push records where the Page is scrolled, which on a phone is its own
// scroll box, not the window.
readScrollFrom(() => pageScrollTop());

function routedDocument() {
  const route = readPageRoute(location.href);
  return route.kind === "page" ? route.pageId : undefined;
}

function routedPreviewId(href: string = location.href) {
  const route = readPageRoute(href);
  return route.kind === "page"
    ? route.pageId
    : route.kind === "project"
      ? route.projectId
      : undefined;
}

// A render link (render-route.ts): its token leaves the address before
// anything else runs, and the app never mounts. The render page loads with
// the editor and its stylesheet (render-page.ts) under the load deadline
// armed here, ahead of the rest of the shell. `editor` is read only once
// this module has run, so a throw below still leaves the page an end state:
// failed when `editor` was never built, and the render page's own otherwise.
const render = takeRenderRoute(location, history);
if (render)
  bootRenderPage(
    render,
    window,
    () => editor.readyWhile(() => true),
    (module, loadMs) => module!.renderPage({ ...render, loadMs }),
  );
// Opening a Page rewrites the address to its canonical path, and the library
// rewrites its own, both dropping the query, so read the opening settings
// before anything routes. `?grid=1` asks for the grid, so it becomes the
// remembered display that every library this tab mounts opens on. A render
// page reads none of them.
if (!render) {
  glideSettings();
  marginRequested();
  if (gridRequested()) writeDisplayMode(globalThis.window, "grid");
}

// The editor, and the WASM runtime it waits for, load beside the shell from
// boot on a Page and Project content. Home (/) and the Page, Project and Inbox
// lists warm them once the session names an account; elsewhere the first Page
// open or creation starts them (wasm-preload.ts editorStart, which theme.js
// reads too). A Page session
// exists only once it has loaded, so code that holds a session reads
// `editor.module` directly. A failed module or style import, or a Mermaid renderer that fails
// to load later, asks the server for its build, except on a render page,
// which requests only its own routes. Starting the import also
// preloads the WASM where theme.js didn't, so both download together.
const editor = new EditorLoader({
  load: () => {
    preloadWasm(document);
    return import("./page-editor.ts").then((module) => {
      if (!render) module.onRendererUnavailable(() => void buildMonitor.check());
      return module;
    });
  },
  // A list warms the editor code. Only opening or creating a Page needs its styles.
  loadStyles: () => import("./wordgard.css"),
  checkBuild: () => render || buildMonitor.check(),
});
const editorStarts = editorStart(readPageRoute(location.href));
if (editorStarts === "boot") editor.start();
/** The lists' warm-up, on each session answer that names an account. */
const warmForAccount = () => {
  if (editorStarts !== "account" || editor.store.snapshot().name !== "idle") return;
  preloadWasm(document, { priority: "low" });
  editor.start();
};
// The routed Page's read-only preview from the head script's discovery
// (boot-preview.ts). Read at boot, before a session can take that request.
// The shell reports the session, navigation, failed opens and the live Page
// to it. A library click gets a fresh instance, never a retired answer.
const previews = new Store(new BootPreview());
{
  const previewId = routedPreviewId();
  if (previewId) previews.snapshot().start(previewId, earlyConnectAnswer(previewId));
}
// The scroll to the address's heading, and Back and Forward's scroll
// positions (heading-scroll.ts). It starts at boot so that the reader
// scrolling the loading preview calls the heading's scroll off.
const headingScroll = new HeadingScroll();
headingScroll.start();
headingScroll.requestFromAddress();
// A pointer going down on a Page row is a strong hint a Page opens next.
const warmEditor = () => editor.start();
// What the App does with an answer for another account than the tab's
// (another window signed in): the library's list_pages, the Browse picker's
// walk and list_projects all report here, and the session's recovery
// (signed-out-recovery.ts) rechecks who is signed in, bounded like a 401's.
// `generation` is that recovery's session check generation. Set while the
// App is mounted. `recovering` says a recovery is running, which asks for the
// account's Projects itself.
const accountHooks = { otherAccount: () => {}, generation: () => 0, recovering: () => false };
// The account's Projects, one list_projects walk shared by the library's
// Project filter, the Browse picker, Move to… and /projects.
const projectList = new ProjectList({
  onVerified: (principal, projects) => void libraryDevice.writeProjects(principal, projects),
  call: tool,
  onOtherAccount: () => accountHooks.otherAccount(),
});
// The App's handler for the Browse picker's error line, set while it is
// mounted.
const pickerHooks: { report: (message: string) => void } = { report: () => {} };
// The Browse picker (picker-walk.ts): open or closed, and the walk of every
// Page the account can open while it is open. It starts from the library's
// first page when this tab showed it within the cache's age limit (read
// only: the walk is not a library view). Closing it aborts the request in
// flight, so a cancelled walk's 401 never starts a recovery.
// Each list_pages response shows as it lands, so Go to's Recent fills from
// the first one.
const picker = new PickerWalk({
  walk: ({ signal, progress }) => listAllPages(tool, { signal, progress }),
  seed: (principal) => listingCache.read(principal, LIBRARY_DEFAULTS),
  report: (message) => pickerHooks.report(message),
  onOtherAccount: () => accountHooks.otherAccount(),
  generation: () => accountHooks.generation(),
});
// Go to's Project group: the open Page's Project's Pages, walked under that
// Project while Go to is open over it (`scope`). It fails quietly in its
// group; the picker's error line is the walk above's.
const projectWalk = new PickerWalk({
  walk: ({ signal, scope, progress }) => listAllPages(tool, { signal, projectId: scope, progress }),
  onOtherAccount: () => accountHooks.otherAccount(),
  generation: () => accountHooks.generation(),
});
// What links to other Pages show this tab's reader (page-refs.ts): titles
// and cards read with this tab's session, in memory only. Forgotten with the
// account, like the listing cache.
const pageRefs = new PageRefs();
provideChitRefs(pageRefs);
// The account's comment inbox: the library's Inbox count (threads waiting
// on the person), and the read marks the Comments panel and the inbox screen
// send. Both live as long as the shell, so a mark asked for just before a
// navigation still goes.
const inboxCount = new InboxCount({
  call: tool,
  onOtherAccount: () => accountHooks.otherAccount(),
});
// The inbox screen is its own chunk: the library at / never needs it. A
// chunk that fails to load reaches the shell's ScreenBoundary, which offers
// Reload.
const ProjectsIndex = lazyDialog((module) => module.ProjectsIndex);
const Inbox = lazy(() => import("./Inbox.tsx").then((module) => ({ default: module.Inbox })));
const inboxMarks = new InboxMarks({
  call: tool,
  onUnread: (waiting) => inboxCount.observe(waiting),
  onRecount: () => inboxCount.refresh(),
  onOtherAccount: () => accountHooks.otherAccount(),
});
/** Forget the rows and Projects remembered for the account: it signed out or
 * another one signed in. The Browse picker closes and drops its walk; nothing
 * here starts a request. With `device`, the library's device cache goes too
 * (every account's); resolves once that removal settles. */
function forgetAccountData({ device = true } = {}) {
  const cleared = Promise.all([
    device ? listingCache.clearDevice() : (listingCache.clear(), Promise.resolve()),
    clearPageProfiles(),
  ]).then(() => undefined);
  projectList.reset();
  picker.forget();
  projectWalk.forget();
  pageRefs.clear(null);
  inboxCount.reset();
  inboxMarks.reset();
  return cleared;
}
/** The same, for a tool call the server refused as signed out, before the
 * session check says who is signed in. The Browse picker drops its rows but
 * stays open to say why; the check's answer closes it through
 * forgetAccountData if the account changed or signed out. Nothing here starts
 * a request, and the link previews hold every ask until a session answer
 * (pageRefs.refused, released in onSession), so a 401 handled here can't
 * cause another before the session check answers. */
function forgetRefusedAccountData() {
  listingCache.clear();
  projectList.reset();
  picker.refused();
  projectWalk.refused();
  pageRefs.refused();
}
type LocalListing = {
  revision: number;
  pages: Awaited<ReturnType<typeof listLocalPages>>;
  wasClosing?: (principal: string, pageId: string) => boolean;
};
const NO_LOCAL_PAGES: LocalListing["pages"] = [];
const NO_PROJECTS: readonly Project[] = Object.freeze([]);
// The sessions this tab owns. The reload gate follows them from here.
const host = new SessionHost<PageSession>();
reloadGate.watch(host);
// The screen being left, in view while a Page or Project opens (open-hold.ts).
const openHold = new OpenHold({ document, visit: () => host.generation });
const installedSession = (state: ReturnType<typeof host.store.snapshot>) => state.current;
function projectDetailsTransition(state: ProjectState, event: ProjectEvent): ProjectState {
  if (event.type === "reset")
    return event.value ? { name: "ready", value: event.value } : { name: "idle", value: null };
  if (event.type === "load" && ["idle", "failed"].includes(state.name))
    return { name: "loading", projectId: event.projectId, value: null };
  if (state.name === "loading" && event.type === "loaded")
    return { name: "ready", value: event.value };
  if (state.name === "loading" && event.type === "failed")
    return { name: "failed", projectId: state.projectId, value: null, error: event.error };
  return state;
}

// The build banner already asks for a reload when the editor can't load.
const bannerShows = (error: unknown) =>
  !!error && typeof error === "object" && "code" in error && error.code === "EDITOR_UNAVAILABLE";

function App() {
  const documentDisclosure = useDismissibleDisclosure(),
    activityDisclosure = useDismissibleDisclosure(),
    newDisclosure = useDismissibleDisclosure();
  const pageCommands = useRef<import("./PageControls.tsx").PageCommands | null>(null);
  const [account, setAccount] = useState<Owner | null | undefined>(undefined),
    [menuAccount, setMenuAccount] = useState<MenuAccount | null>(null),
    [, paint] = useState(0),
    [error, setError] = useState(""),
    // The session check's banner: { message, signIn } or null.
    [sessionNotice, setSessionNotice] = useState<ReturnType<typeof sessionAnswerNotice>>(null),
    [notice, setNotice] = useState(""),
    // This browser's local catalog for the account (local-catalog.ts), as
    // the last refresh read it. The library and the picker show its drafts.
    [localListing, setLocalListing] = useState<LocalListing | null>(null),
    // A Page the host refused to open for its document format, with no
    // session: { pageId, principal } for its stopped screen, or null.
    [unopened, setUnopened] = useState<Unopened | null>(null),
    // A Page or Project open the host refused because this account can't
    // read it (no-access.ts): its screen, or `none`.
    [noAccess, dispatchNoAccess] = useReducer(noAccessStep, NO_ACCESS_INITIAL),
    // list_pages' `quota` for the signed-in account, from the library's
    // latest answer, or null. The account menu shows it on every screen.
    [quota, setQuota] = useState<unknown>(null),
    [projectOpen, setProjectOpen] = useState<string | null>(null),
    // A listing screen: { kind: "projects" | "pages" | "home" | "inbox",
    // library, inbox, visit, principal } or null. "home" and "pages" are the
    // Pages library at / and /pages; `inbox` is the comment inbox's view.
    // `visit` remounts the listing for each navigation to it; Back
    // and Forward from one library address to another keep it, and the
    // mounted library takes the new `library` (normalizeLibraryView), which
    // also follows the view chosen there. Null shows the library at the
    // address's view.
    [index, setIndex] = useState<Visit | null>(null),
    // read_page's location for the open Page, null until it answers.
    [placement, setPlacement] = useState<Placement | null>(null),
    [projectDetails, dispatchProjectDetails] = useReducer(projectDetailsTransition, {
      name: "idle",
      value: null,
    }),
    // The open Project's Pages: { pageId, pages },
    // or null until list_pages answers.
    [projectPages, setProjectPages] = useState<{
      pageId: string;
      pages: Awaited<ReturnType<typeof listProjectPages>>;
    } | null>(null),
    // The New Project or Move to… dialog: null, { kind: "create" } or
    // { kind: "move", pageId, title, projectId }. Each runs its own machine.
    [containerDialog, setContainerDialog] = useState<ContainerDialog | null>(null),
    // The rail lists the open Page's Project (PageRail.tsx): that Project's
    // Pages stay listed for it, as they do while Go to is open.
    [railTree, setRailTree] = useState(false);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null),
    [toolbarOpen, setToolbarOpen] = useState(false),
    [active, setActive] = useState<string | null>(null),
    [pickerError, setPickerError] = useState(""),
    [creating, setCreating] = useState(false),
    // One creation at a time, and placed creates to replay (page-create-machine.ts).
    [creations] = useState(pageCreations),
    [opening, setOpening] = useState(false),
    [focusBlock, setFocusBlock] = useState<string | null>(null),
    [titleFocusRequest, setTitleFocusRequest] = useState<PageSession | null>(null),
    [localRecoveries, setLocalRecoveries] = useState<
      Awaited<ReturnType<PageSession["listRecoveries"]>>
    >([]),
    [dashboardQuery, setDashboardQuery] = useState("");
  const session = useStore(host.store, installedSession);
  const page = session?.snapshot(),
    threads: CommentThread[] = page?.comments ?? [];
  const statusStack = useRef<HTMLDivElement>(null);
  const preview = useStore(previews);
  const bootPreviewState = useStore(preview.store);
  const prepared = useStore(preview.prepared);
  const editorState = useStore(editor.store);
  const editorUnavailable = editorState.name === "failed";
  // The Inbox count, for the Comments panel's Next waiting thread control:
  // loaded while threads wait or the count is unknown.
  const inbox = useStore(inboxCount.store);
  // The account's Projects, once list_projects answered for this account.
  const projectState = useStore(projectList.store);
  // An answer or a failure for another account says nothing of this one.
  const projectsStatus =
    (projectState.status === "ready" || projectState.status === "failed") &&
    projectState.principal !== account?.principal
      ? "idle"
      : projectState.status;
  const projectsReady = projectsStatus === "ready";
  const localPages = localListing?.pages ?? NO_LOCAL_PAGES;
  const projects = projectsReady ? projectState.projects : NO_PROJECTS;
  // The Browse picker: open while its machine is, for the signed-in account.
  const pickerSnapshot = useStore(picker.store);
  const pickerOpen = pickerSnapshot.state.name !== "closed";
  const pickerLoading =
    pickerSnapshot.state.name === "loading" || pickerSnapshot.state.name === "refreshing";
  const pickerFailed =
    pickerSnapshot.state.name === "failed" || pickerSnapshot.state.name === "checking";
  const projectWalkSnapshot = useStore(projectWalk.store);
  // Rendered only beside a session; handlers read editor.module when they run.
  const editorModule = editor.module;
  const auth = useRef<ReturnType<typeof maintainBrowserSession> | null>(null),
    authentication = useRef<BrowserAccount | null>(null),
    // Where the installed Page is (projects.ts watchPageLocation), asked
    // until found; stopped when the Page is left or replaced.
    placementWatch = useRef<ReturnType<typeof watchPageLocation> | null>(null),
    catalogRevision = useRef(0),
    retitledProjectOnLeave = useRef(false),
    indexVisits = useRef(0),
    // What this render shows, for handlers bound at mount (popstate).
    screen = useRef<{
      principal: string | undefined;
      waiting: boolean;
      index: Visit | null;
      projectOpen: string | null;
      opening: boolean;
      placement: Placement | null;
      unopened: Unopened | null;
      noAccess: NoAccessState;
    } | null>(null),
    article = useRef<HTMLElement | null>(null),
    // Removes the stand-in field that holds a phone's keyboard until the
    // continuation paragraph has focus.
    releaseKeyboard = useRef<(() => void) | null>(null),
    // The block id when focusBlock came from "Continue writing": its caret
    // goes at the end of the block (placeContinuationCaret), not at its start.
    continuation = useRef<string | null>(null),
    titleInput = useRef<HTMLInputElement | null>(null),
    activeBlock = useRef<string | null>(null),
    headerSearchInput = useRef<HTMLInputElement | null>(null),
    librarySearchBridge = useRef<NonNullable<LibraryProps["searchBridge"]>["current"] | null>(null);
  // Every banner sentence for a failed action comes from failureMessage, so
  // an unreachable server reads the same wherever it surfaced.
  const showError = (error: unknown) => setError(failureMessage(error));
  function activateBlock(id: string | null) {
    setActive(id);
  }
  const { followState, dispatchFollow, toggleFollow } = useFollowMode(editor, session, article);
  const panels = useDocumentPanels({
    session,
    host,
    editor,
    threads,
    projectOpen,
    article,
    titleInput,
    activeBlock,
    statusStack,
    documentDisclosure,
    activateBlock,
    onError: showError,
  });
  const {
    commentsOpen,
    setPickingParagraph,
    setLinkedThread,
    commentsButton,
    composerRef,
    toggleComments,
    openSources,
    pageActionsTrigger,
    resetPanels,
  } = panels;
  // The block whose editor holds the Page's selection, read by returnFocus.
  activeBlock.current = active;
  // True while `revision` is the latest navigation and `principal` still the
  // signed-in account.
  const navigationCurrent = (revision: number, principal: string | null | undefined) =>
    host.isCurrent(revision) && authentication.current?.identity?.principal === principal;
  /** Read this browser's local catalog (the drafts the library and picker
   * show) and the account's Projects. `fresh` asks list_projects again even
   * when a request is in flight, after a create or move this tab made. Page
   * listings belong to their screens: the library lists its own view, and
   * the picker walks every Page only while it is open. */
  const refresh = async ({ fresh = false, listProjects = true } = {}) => {
    const identity = authentication.current?.identity;
    if (!identity) return;
    const revision = ++catalogRevision.current;
    const { pending: closing, includes: wasClosing } = host.closingPages();
    const refreshProjectsAfterClose = retitledProjectOnLeave.current && closing.length > 0;
    retitledProjectOnLeave.current = false;
    // A failure leaves the Project filter empty and everything else usable.
    // Defer `list_projects` behind a closing session only when this tab just
    // renamed a Project; leaving a regular Page refreshes Projects immediately.
    if (listProjects && !refreshProjectsAfterClose)
      void projectList.request(identity.principal, { fresh }).catch(() => {});
    const local = await listLocalPages(identity).catch(() => null);
    const stillCurrent = () =>
      identity.principal === authentication.current?.identity?.principal &&
      revision === catalogRevision.current;
    if (!stillCurrent()) return;
    setLocalListing(local && { revision, pages: local, wasClosing });
    // A Page left by this navigation drains and writes its final local
    // checkpoint (title included) in the background. Read again once it lands.
    if (closing.length)
      void Promise.all(closing)
        .then(() => {
          if (listProjects && refreshProjectsAfterClose && stillCurrent())
            void projectList.request(identity.principal, { fresh: true }).catch(() => {});
          return listLocalPages(identity);
        })
        .then((latest) => {
          if (stillCurrent()) setLocalListing({ revision, pages: latest });
        })
        .catch(() => {});
  };
  function showFormatting(open: boolean, focus = false) {
    setToolbarOpen(open);
    if (documentDisclosure.current) documentDisclosure.current.open = false;
    if (focus && open)
      requestAnimationFrame(() => {
        toolbar?.querySelector<HTMLElement>("select:not(:disabled),button:not(:disabled)")?.focus();
      });
  }
  function formattingShortcut(event: KeyboardEvent | React.KeyboardEvent) {
    if (
      session?.canWrite &&
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      event.key === "F10"
    ) {
      event.preventDefault();
      event.stopPropagation();
      showFormatting(true, true);
    }
  }
  function resetDocumentUI() {
    resetPanels();
    setActive(null);
    setToolbarOpen(false);
    setFocusBlock(null);
    continuation.current = null;
    releaseKeyboard.current?.();
    setTitleFocusRequest(null);
    setLocalRecoveries([]);
  }
  /** Leave the installed Page. It keeps syncing until its receipt (bounded)
   * so leaving never drops a save; the host tracks the close. */
  function releaseCurrent(options?: { restore?: boolean }) {
    // A return to the library paints the title this tab last showed, its own
    // rename or a peer's, over the one it remembered. A Page the host deleted
    // or stopped sharing leaves what this tab remembers instead.
    const leaving = host.current;
    // A visit that skips refresh must not rely on a pre-edit catalog.
    if (leaving) catalogRevision.current++;
    const leavingProjectId = screen.current?.projectOpen ?? contentProject();
    if (leaving?.hidden) listingCache.forget(leaving.pageId);
    else if (leaving?.doc) {
      listingCache.retitle(leaving.pageId, leaving.doc.title);
      if (leavingProjectId && projectList.retitle(leavingProjectId, leaving.doc.title))
        retitledProjectOnLeave.current = true;
    }
    placementWatch.current?.stop();
    placementWatch.current = null;
    host.release({ ...options, onError: showError });
    resetDocumentUI();
  }
  async function loadProjectDetails(next: PageSession, projectId: string) {
    const current = () =>
      host.current === next &&
      !next.authRequired &&
      next.identity?.principal === authentication.current?.identity?.principal;
    if (!current()) return;
    dispatchProjectDetails({ type: "load", projectId });
    setError("");
    try {
      const value = await tool("get_project", { project_id: projectId });
      if (current()) dispatchProjectDetails({ type: "loaded", value });
    } catch (error) {
      if (current()) {
        dispatchProjectDetails({ type: "failed", error: failureMessage(error) });
        showError(error);
      }
    }
  }
  async function install(
    next: PageSession,
    revision: number,
    {
      focus = false,
      focusEmpty = true,
      project = null,
    }: { focus?: boolean; focusEmpty?: boolean; project?: Project | null } = {},
  ) {
    if (!host.install(next, revision, authentication.current?.identity?.principal)) {
      await next.close();
      return false;
    }
    previews.snapshot().dispatch({ type: "installed" });
    // A session takes the screen from a refusal's. Not every install comes
    // through open(): a new draft installs directly, and when its session
    // leaves, the refusal must not be what is left.
    setUnopened(null);
    dispatchNoAccess({ type: "cleared" });
    setIndex(null);
    setPlacement(null);
    dispatchProjectDetails({ type: "reset", value: project });
    setProjectPages(null);
    // Breadcrumbs show only the Project and parents this account can open.
    // A Project's content document also lists its Pages. A Page created in
    // this tab isn't on the server until it registers, so the location is
    // asked for again as the session registers and connects.
    placementWatch.current?.stop();
    const current = () =>
      host.current === next &&
      !next.authRequired &&
      next.identity?.principal === authentication.current?.identity?.principal;
    const watch = watchPageLocation(next, {
      locate: () => pageLocation(tool, next.pageId),
      current,
      onFound: (value) => {
        setPlacement((shown) => shown ?? { ...value, of: next.pageId });
        if (value.project_id && project?.project_id !== value.project_id)
          void loadProjectDetails(next, value.project_id);
        if (value.kind === "project" && value.project_id) {
          // Only disclosed Project metadata may canonicalize a legacy document link.
          setProjectOpen(value.project_id);
          writePageRoute(value.project_id, {
            replace: true,
            slug: pageTitleSlug(sessionTitle(next)) ?? pageTitleSlug(project?.title),
            thread: shownThread(next.pageId, location.href),
            focus: shownFocus(next.pageId, location.href) ?? undefined,
          });
        }
      },
    });
    placementWatch.current = watch;
    const listRecoveries = () =>
      void next
        .listRecoveries()
        .then((records) => {
          if (host.current === next) setLocalRecoveries(records);
        })
        .catch(() => {});
    // The inline composer's draft lives only here. A refusal reads it into
    // the recovery archive before the UI resets.
    next.watchCommentDrafts(() => {
      if (host.current !== next || !composerRef.current || !editor.module) return [];
      const { composer: current, body } = composerRef.current.snapshot();
      if (!current || !editor.module.hasDraftText(body)) return [];
      return [
        {
          kind: "comment",
          ...editor.module.draftRecord(body),
          quote: current.quote,
          anchor: current.draft,
        },
      ];
    });
    // A refusal hides the Page at once and archives its copy afterwards:
    // list the archive again each time a write settles, a retry included.
    let hiding = next.hidden,
      settled = next.phase$.snapshot().name;
    next.subscribe(() => {
      if (host.current === next) {
        paint((n) => n + 1);
        watch.changed();
        if (next.accessReloadRequired && !next.recoveryPending) void reloadAccess(next);
        if (next.hidden && !hiding) {
          hiding = true;
          resetDocumentUI();
        }
        const phase = next.phase$.snapshot().name;
        if ((phase === "retired" || phase === "retireFailed") && phase !== settled)
          listRecoveries();
        settled = phase;
      }
    });
    listRecoveries();
    // A short note the open left, such as a discarded local copy.
    if (next.openNotice) setNotice(next.openNotice);
    if (next.accessReloadRequired && !next.recoveryPending) void reloadAccess(next);
    const first = next.doc ? (editor.module!.orderedBlockIds(next.doc)[0] ?? null) : null;
    activateBlock(first);
    // An empty Page opens with the caret in its empty paragraph, where
    // a pointer and keyboard are ready for it. A new Page names itself first,
    // and a phone keeps its keyboard down until someone taps.
    const empty =
      focusEmpty &&
      next.canWrite &&
      editor.module!.isEmptyPage(next.doc) &&
      matchMedia("(pointer: fine)").matches;
    if (focus || empty) setFocusBlock(first);
    return true;
  }
  function reloadAccess(previous = host.current) {
    // Reload waits while the old replica archives and closes, e.g. when a
    // restored Page moves from its reader replica to the writer replica.
    return host.reloadAccess(previous, { install, onError: showError });
  }
  function downloadDraft(
    record?: Parameters<PageSession["exportRecovery"]>[0],
    { bundle = false } = {},
  ) {
    let draft;
    try {
      draft = bundle
        ? host.current?.exportRecoveries(localRecoveries)
        : host.current?.exportRecovery(record);
    } catch (error) {
      showError(error);
      return;
    }
    if (!draft) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(draft, null, 2)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `${draft.page_id}-local-${bundle ? "copies" : "draft"}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function saveRecoveryCopy() {
    const current = host.current;
    if (!current) return;
    try {
      await current.saveRecoveryCopy();
      if (host.current !== current) return;
      const records = await current.listRecoveries();
      if (host.current !== current) return;
      setLocalRecoveries(records);
    } catch (error) {
      if (host.current === current) showError(error);
    }
  }
  const dashboard =
    useRef<ReturnType<NonNullable<typeof editor.module>["watchDashboard"]>>(undefined);
  function eligible(id: string, principal: string) {
    return (
      localListing?.revision === catalogRevision.current &&
      !localListing.wasClosing?.(principal, id) &&
      !localPages.some((row) => row.page_id === id)
    );
  }
  /** Start `run`, a move to a Page or Project, with the screen showing now
   * held in view until the new one draws. The session check, another
   * account's screen and a wait already showing aren't worth holding. */
  function holdScreen<T>(run: () => T | Promise<T>) {
    const shown = screen.current;
    return openHold.move(
      run,
      !!shown?.principal &&
        shown.principal === authentication.current?.identity?.principal &&
        !shown.waiting,
    );
  }
  /** The reader's latest move stays in the shown document, so one still
   * waiting for its picture is off. */
  function stay() {
    openHold.dispatch({ type: "left" });
  }
  /** Open a Page or Project content: openNow, behind the held screen. */
  function open(id: string | null, options?: OpenOptions) {
    // The picker leaves the held picture.
    picker.close();
    if (id && host.current?.pageId === id) {
      stay();
      return openNow(id, options);
    }
    return holdScreen(() => openNow(id, options));
  }
  /** Open a Page. `nameIt` is for a Page just created: focus its title
   * rather than its empty body. `slug` is the Page's title slug when the
   * link that opened it knew the title, so the address shows it at once.
   * Project routes resolve their content document inside the same fenced
   * navigation, without rewriting the address. */
  async function openNow(
    id: string | null,
    {
      fromLibrary = false,
      focus = false,
      historyMode = "push",
      nameIt = false,
      projectId = null,
      project: initialProject = null,
      anchor = null,
      slug = null,
      thread = null,
      item = null,
    }: OpenOptions = {},
  ) {
    // A thread to show once the Page's comments are in, as ?thread= does on
    // a direct load. The address names it too, so a reload, a copied
    // address or Back shows it again. Every new visit sets or clears it, so
    // one that never reached its comments can't open a thread on a later
    // visit; a reopen in place (historyMode "none") keeps it. The thread's
    // passage is brought into view unless this history entry has a scroll
    // position of its own to restore (Back, Forward): a pushed entry has none.
    const linked =
      thread && (id || projectId)
        ? {
            ...(id ? { pageId: id } : {}),
            ...(projectId ? { projectId } : {}),
            id: thread,
            reveal: historyMode === "push" || savedScroll() === null,
          }
        : { id: null };
    if (historyMode !== "none" || linked.id) setLinkedThread(linked);
    if (historyMode !== "none")
      writePageRoute(projectId ?? id, {
        replace: historyMode === "replace",
        anchor,
        slug: slug ?? pageTitleSlug(initialProject?.title),
        thread,
        focus: item ?? undefined,
      });
    headingScroll.navigated(projectId ?? id);
    previews.snapshot().dispatch({ type: "navigated", pageId: projectId ?? id });
    picker.close();
    setNotice("");
    setUnopened(null);
    dispatchNoAccess({ type: "cleared" });
    setProjectOpen(projectId);
    if (id && host.current?.pageId === id) {
      const placed = contentProject();
      if (placed) {
        setProjectOpen(placed);
        writePageRoute(placed, {
          replace: true,
          slug: pageTitleSlug(sessionTitle(host.current)),
          thread: thread ?? shownThread(id, location.href),
          focus: item ?? shownFocus(id, location.href) ?? undefined,
        });
      }
      if (historyMode === "push") linkFollowed();
      return;
    }
    const controller = new AbortController();
    const revision = host.navigate(controller);
    setError("");
    setOpening(true);
    releaseCurrent();
    const principal = authentication.current?.identity?.principal;
    // Only a completed read for this account can rule out a local draft.
    // A read racing a checkpoint is inconclusive for that Page until the
    // post-close read lands. Always start the editor in parallel.
    const discovery =
      fromLibrary && id && principal && eligible(id, principal) ? startPageDiscovery(id) : null;
    if (discovery && id && principal) {
      const nextPreview = new BootPreview("library");
      nextPreview.start(id, discovery.preview, dashboard.current?.take(id, principal));
      nextPreview.dispatch({ type: "session", principal });
      previews.update(() => nextPreview);
      controller.signal.addEventListener("abort", discovery.drop, { once: true });
    }
    try {
      // A quick Back may revisit a replica whose final local checkpoint is
      // still flushing. Wait only for that same Page, never an unrelated one.
      let project: Project | null =
        initialProject &&
        projectId &&
        initialProject.project_id === projectId &&
        initialProject.document_id
          ? initialProject
          : null;
      if (projectId) {
        if (!project) {
          project = await tool("get_project", { project_id: projectId });
          if (!navigationCurrent(revision, principal)) return;
        }
        id = project.document_id ?? null;
        if (!id) throw new Error("This Project has no document to open.");
      }
      if (!id) return;
      const pageId = id;
      await host.closingFor(principal, id);
      if (!host.isCurrent(revision)) return;
      const loaded = await editor.readyWhile(() => navigationCurrent(revision, principal));
      if (!loaded) return;
      const { PageSession, openPageWithRetry } = loaded;
      const next = await openPageWithRetry(
        () =>
          PageSession.open(pageId, {
            discovery: discovery?.slots,
            preview: { boot: previews.snapshot(), signal: controller.signal },
            projectId,
            authentication: authentication.current,
            refreshSession: () => auth.current!.refresh(),
          }),
        { signal: controller.signal },
      );
      if (nameIt) {
        if (await install(next, revision, { focusEmpty: false })) setTitleFocusRequest(next);
      } else await install(next, revision, { focus, project });
    } catch (error) {
      if (host.isCurrent(revision)) previews.snapshot().dispatch({ type: "refused" });
      const principal = authentication.current?.identity?.principal;
      // A Page or Project this account can't read gets the No access screen.
      const refusal = noAccessRefusal(error, {
        current: host.isCurrent(revision),
        pageId: id,
        projectId,
        principal,
      });
      // A Page in a format the host doesn't open gets its own screen, where
      // its owner can move it to Trash. Project content is left to its
      // Project.
      if (host.isCurrent(revision) && id && principal && !projectId && formatRefused(error))
        setUnopened({ pageId: id, principal });
      else if (refusal) dispatchNoAccess({ type: "refused", refusal });
      else if (host.isCurrent(revision) && !bannerShows(error)) showError(error);
    } finally {
      discovery?.drop();
      host.finishRequest(controller);
      if (host.isCurrent(revision)) setOpening(false);
    }
  }
  /** Show the Pages library at /, with `library` as its view. */
  function home(
    event: React.MouseEvent | null,
    { historyMode = "push", refreshCatalog = true, library = LIBRARY_DEFAULTS } = {},
  ) {
    if (event) {
      if (!isPlainNavigation(event)) return;
      event.preventDefault();
    }
    host.navigate();
    openHold.dispatch({ type: "left" });
    headingScroll.navigated(null);
    previews.snapshot().dispatch({ type: "navigated", pageId: null });
    releaseCurrent();
    setAccount(authentication.current?.identity ?? null);
    setError("");
    setNotice("");
    setOpening(false);
    picker.close();
    setUnopened(null);
    dispatchNoAccess({ type: "cleared" });
    setProjectOpen(null);
    setIndex(listingVisit("home", library));
    if (historyMode !== "none")
      writeRoute(libraryPath("/", library), {
        replace: historyMode === "replace",
        state: { pageId: null },
      });
    if (refreshCatalog) void refresh().catch((error) => showError(error));
  }
  /** A new visit to a listing screen, for setIndex. */
  function listingVisit(kind: ScreenKind, library: LibraryView = LIBRARY_DEFAULTS): Visit {
    return {
      kind,
      library,
      visit: ++indexVisits.current,
      principal: authentication.current?.identity?.principal ?? null,
      // Whether this tab's credential can write, which read marks need.
      canWrite: authentication.current?.canWrite === true,
    };
  }
  /** The Project whose content the installed session is, or null. Handlers
   * bound at mount ask too, so it reads the last render's placement, which
   * can still be the previous session's just after an install. */
  function contentProject(): string | null {
    const placed = screen.current?.placement;
    return placed?.kind === "project" && placed.of === host.current?.pageId
      ? placed.project_id
      : null;
  }
  function openProject(
    projectId: string,
    {
      historyMode = "push",
      anchor = null,
      project = null,
      slug = null,
      thread = null,
      item = null,
    }: OpenOptions = {},
  ) {
    if (contentProject() === projectId) {
      stay();
      const linked = thread
        ? { projectId, id: thread, reveal: historyMode === "push" || savedScroll() === null }
        : { id: null };
      if (historyMode !== "none" || linked.id) setLinkedThread(linked);
      if (historyMode !== "none")
        writePageRoute(projectId, {
          replace: historyMode === "replace",
          anchor,
          slug: slug ?? pageTitleSlug(sessionTitle(host.current) ?? project?.title),
          thread,
          focus: item ?? undefined,
        });
      headingScroll.navigated(projectId);
      setProjectOpen(projectId);
      if (historyMode === "push") linkFollowed();
      return;
    }
    return open(null, { projectId, project, historyMode, anchor, slug, thread, item });
  }
  /** A link within the open document is in the address: a view or image it
   * names opens, and an overlay it doesn't name closes. */
  function linkFollowed() {
    window.dispatchEvent(new Event(FOCUS_LINK_EVENT));
  }
  /** A link to a Page or Project, from Page content or its hover card. */
  function openRoute(
    route: import("./PageLinkCard.tsx").PageLinkRoute & { slug?: string | null },
    anchor: string | null = null,
    { thread = null, item = null }: Pick<OpenOptions, "thread" | "item"> = {},
  ) {
    const options = { anchor, slug: route.slug ?? null, thread, item };
    if (route.kind === "page") {
      headingScroll.request(route.pageId, anchor);
      void open(route.pageId, options);
    } else if (route.kind === "project") {
      headingScroll.request(route.projectId, anchor);
      void openProject(route.projectId, options);
    }
  }
  /** Follow a link to one of the app's screens (app-links.ts). */
  function followLink(link: AppLink) {
    // Signed out, the server decides what an address shows.
    if (!authentication.current?.identity) return false;
    if (link.kind === "index") {
      if (link.route.kind === "home") home(null, { library: link.route.library });
      else openIndex(link.route);
      return true;
    }
    const open = host.current?.pageId ?? null;
    if (link.kind === "document") {
      const { route, anchor, thread, item } = link;
      if (route.kind !== "page" || route.pageId !== open || thread || item) {
        openRoute(route, anchor, { thread, item });
        return true;
      }
    }
    stay();
    if (link.anchor) {
      headingScroll.showSection(link.anchor, routedPreviewId() ?? open);
      linkFollowed();
    }
    return true;
  }
  /** Show an index route (readPageRoute's `projects`, `pages`, `inbox` or
   * `trash`). */
  function openIndex(route: PageRoute, { historyMode = "push" } = {}) {
    if (!isIndexRoute(route)) return;
    home(null, { historyMode: "none", refreshCatalog: false });
    if (historyMode !== "none") writeRoute(route.path, { replace: historyMode === "replace" });
    // A table's page is in the editor's chunk (page-editor.ts).
    if (route.kind === "table") editor.start();
    setIndex({
      ...listingVisit(route.kind, route.kind === "pages" ? route.library : undefined),
      inbox: route.kind === "inbox" ? route.inbox : undefined,
      tableId: route.kind === "table" ? route.tableId : undefined,
    });
  }
  const openTable = (tableId: string) =>
    openIndex({ kind: "table", tableId, path: tablePath(tableId) });
  /** Header Inbox, Back to Pages links, and the switcher's index links.
   * Pages opens the library at /. */
  function navigateIndex(kind: string) {
    if (kind === "projects") openIndex(readPageRoute(PROJECTS_PATH));
    else if (kind === "inbox") openIndex(readPageRoute(INBOX_PATH));
    else home(null);
  }
  /** A filter chosen on the inbox: its address follows, as a new history
   * entry, while visit `visit` still shows. */
  const followInbox = (visit: number) => (view: InboxView) => {
    if (indexVisits.current !== visit || readPageRoute(location.href).kind !== "inbox") return;
    setIndex((current) => (current?.visit === visit ? { ...current, inbox: view } : current));
    writeRoute(inboxPath(view), { state: { pageId: null } });
  };
  /** Whether listing visit `visit` is still on screen for the account that
   * started it, at a listing address. */
  const indexCurrent = (visit: number, principal: string | null) => {
    const route = readPageRoute(location.href);
    return (
      indexVisits.current === visit &&
      authentication.current?.identity?.principal === principal &&
      (isIndexRoute(route) || isLibraryRoute(route))
    );
  };
  /** A listing failure goes to the screen's banner like any failed action,
   * while its screen is still the one showing. */
  const reportListing = (visit: number, principal: string | null) => (message: string) => {
    if (indexCurrent(visit, principal)) setError(message);
  };
  // Following a Project or Shared with you uses the link's Home address.
  // Sorting or searching an existing listing keeps its original base.
  const libraryDestination = (
    route: Extract<PageRoute, { kind: "home" | "pages" }>,
    library: LibraryView,
  ) =>
    (library.access === "shared" && route.library.access !== "shared") ||
    (library.projectId &&
      library.projectId !== NO_PROJECT &&
      library.projectId !== route.library.projectId)
      ? "/"
      : libraryBase(route);
  /** A view chosen in the library: the address and the visit's view follow
   * it, so Back, a reload, or a remount after a failed Page open show it
   * again. A choice pushes a history entry; a typed search replaces it. A
   * visit whose address moved on (to the Page it is opening) leaves the
   * address alone. */
  const followLibrary =
    (visit: number, principal: string | null) =>
    (library: LibraryView, { replace }: { replace?: boolean } = {}) => {
      const route = readPageRoute(location.href);
      if (!indexCurrent(visit, principal) || !isLibraryRoute(route)) return;
      const base = libraryDestination(route, library);
      setIndex((current) =>
        current?.visit === visit
          ? { ...current, kind: base === "/" ? "home" : "pages", library }
          : current,
      );
      writeRoute(libraryPath(base, library), { replace, state: { pageId: null } });
    };
  /** The library's view at an address no visit owns: after a Page closed
   * without navigating (moved to Trash, say), / shows the library. */
  const libraryOf = (route: PageRoute) =>
    isLibraryRoute(route) ? route.library : LIBRARY_DEFAULTS;
  const followAddress = (library: LibraryView, { replace }: { replace?: boolean } = {}) => {
    const route = readPageRoute(location.href);
    if (host.current || !isLibraryRoute(route)) return;
    writeRoute(libraryPath(libraryDestination(route, library), library), {
      replace,
      state: { pageId: null },
    });
    setAddressTick((tick) => tick + 1);
  };
  const reportAddressListing = (message: string) => {
    if (!host.current && isLibraryRoute(readPageRoute(location.href))) setError(message);
  };
  const retryListing = (retry: () => void) => {
    setError("");
    retry();
  };
  /** Trash is its own address, so Back returns to what showed before it. */
  function showTrash() {
    openIndex(readPageRoute(TRASH_PATH));
  }
  async function reopen(id: string, { restore = false } = {}) {
    // Access changed on the host; open a fresh session for the current grant.
    // No screen is held: a held move can be dropped, and this one has to
    // replace the session that has the old grant.
    host.navigate();
    stay();
    releaseCurrent({ restore });
    await openNow(id, { historyMode: "none" });
  }
  async function restoreCurrent() {
    const restoring = host.current;
    if (!restoring?.identity) return;
    try {
      await restorePage(tool, restoring.pageId, restoring.identity.principal);
      // The Page is back in the views that list the account's own Pages.
      listingCache.forgetOwnedViews();
      await reopen(restoring.pageId, { restore: true });
      setNotice("Page restored");
      void refresh().catch(() => {});
    } catch (error) {
      showError(error);
    }
  }
  /** Whether the library is on screen for the signed-in account. */
  function libraryShowing() {
    const shown = screen.current;
    return (
      !host.current &&
      !!shown &&
      !shown.opening &&
      !shown.projectOpen &&
      !shown.unopened &&
      shown.noAccess.name === "none" &&
      (shown.index?.kind === "home" || shown.index?.kind === "pages") &&
      shown.index.principal === authentication.current?.identity?.principal
    );
  }
  function followRoute() {
    const route = readPageRoute(location.href);
    const opens =
      route.kind === "page"
        ? host.current?.pageId !== route.pageId
        : route.kind === "project" && contentProject() !== route.projectId;
    if (!opens) {
      stay();
      return followRouteNow();
    }
    // The browser scrolls to the entry's position after popstate, which would
    // move the screen being left. HeadingScroll restores the new one's.
    const top = window.scrollY;
    void holdScreen(followRouteNow);
    if (openHold.state.name === "capturing")
      requestAnimationFrame(() => {
        if (openHold.state.name === "capturing") window.scrollTo({ top, behavior: "instant" });
      });
  }
  function followRouteNow() {
    const route = readPageRoute(location.href);
    // The stopped and No access screens belong to the address that showed
    // them; a route that still refuses shows its screen again from open().
    setUnopened(null);
    dispatchNoAccess({ type: "cleared" });
    // Back or Forward from one library address to another: the mounted
    // library takes the view, so a grouping alone asks for nothing and focus
    // stays put. The address keeps the canonical form.
    if (isLibraryRoute(route) && libraryShowing()) {
      setError("");
      setNotice("");
      picker.close();
      setIndex((current) =>
        current ? { ...current, kind: route.kind, library: route.library } : current,
      );
      writeRoute(route.path, { replace: true, state: { pageId: null } });
      return;
    }
    if (route.kind === "page")
      void open(route.pageId, {
        historyMode: "replace",
        thread: shownThread(route.pageId, location.href),
      });
    // Replace keeps the address canonical.
    else if (route.kind === "project")
      openProject(route.projectId, {
        historyMode: "replace",
        thread: shownThread(route.projectId, location.href),
      });
    // Replace drops a trailing slash or an empty search from the address.
    else if (isIndexRoute(route)) openIndex(route, { historyMode: "replace" });
    // Replace drops unknown or default parameters from the address.
    else if (route.kind === "home")
      home(null, { historyMode: "replace", refreshCatalog: false, library: route.library });
    // An address that names nothing lands on Home, which says so. Replace
    // puts Home's address in its place, so a reload shows Home alone.
    else {
      home(null, { historyMode: "replace", refreshCatalog: false });
      setError("This Page link is not valid.");
    }
    // The Projects index requests its first page through the same ProjectList
    // after its route chunk mounts, even if the local catalog has finished.
    void refresh({ listProjects: route.kind !== "projects" }).catch((error) => {
      if (!host.current) showError(error);
    });
  }
  // Publish the visual viewport's edges for the phone shell, bar and sheets.
  // Everything that reads them needs a keyboard or the shell, and both come
  // with an open Page, so the tracker loads with the editor and stays off
  // the home route's critical path.
  useEffect(() => editorModule?.trackVisualViewport(), [editorModule]);
  // Link previews resolve for the account shown; another drops them all.
  useEffect(() => pageRefs.account(account?.principal ?? null), [account]);
  // The Browse picker reports here.
  useEffect(() => {
    pickerHooks.report = (message) => setPickerError(message);
    return () => {
      pickerHooks.report = () => {};
      picker.close();
    };
  }, []);
  // On phones the status is a dot (its label stays for screen readers), and
  // Share, activity and the page actions sit under one ⋯ menu.
  const [phoneHeader, setPhoneHeader] = useState(() => matchMedia(MOBILE_EDITOR_QUERY).matches);
  const [compactDashboardNav, setCompactDashboardNav] = useState(
    () => matchMedia("(max-width: 1024px)").matches,
  );
  const [, setAddressTick] = useState(0);
  useEffect(() => {
    const media = matchMedia(MOBILE_EDITOR_QUERY);
    const change = () => {
      setPhoneHeader(media.matches);
      if (!media.matches) setPickingParagraph(false);
    };
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const media = matchMedia("(max-width: 1024px)");
    const change = () => setCompactDashboardNav(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    let alive = true;
    const maintenance = maintainBrowserSession({
      // The first refresh takes the request theme.js started (early-session.ts).
      request: () => requestSession(request).then(browserSessionResponse),
      onSession: ({ accountMenu, ...result }, { refusal }) => {
        if (!alive) return;
        // A refusal keeps the sign-out below and says why it happened.
        setSessionNotice(
          sessionAnswerNotice(refusal, { signedIn: !!authentication.current?.identity }),
        );
        // Before anything renders for the new answer: a different or no
        // account retires the boot preview.
        previews
          .snapshot()
          .dispatch({ type: "session", principal: result.identity?.principal ?? null });
        const changed = authentication.current?.identity?.principal !== result.identity?.principal;
        if (changed) {
          host.navigate();
          openHold.dispatch({ type: "left" });
          // Attempts to replay belong to the account that made them.
          creations.account(result.identity?.principal ?? null);
          // The stopped and No access screens answered for the account that
          // opened them.
          setUnopened(null);
          dispatchNoAccess({ type: "cleared" });
          catalogRevision.current++;
          // Rows and Projects remembered for one account never show another.
          // The tab's first answer isn't a change of account: the device
          // cache stays, keyed by principal, for the account it names.
          void forgetAccountData({ device: authentication.current !== null });
          const route = readPageRoute(location.href);
          if (
            result.identity &&
            isLibraryRoute(route) &&
            thumbnailView(route.library) &&
            readDisplayMode(window) === "grid"
          )
            void listingCache.prepareThumbnails(result.identity.principal);
          setLocalListing(null);
          setQuota(null);
          setOpening(false);
        } else {
          // Every session answer for the same account lands here, whatever
          // asked: the signed-out recovery's check, the renewal timer, a
          // return to the tab. It releases link previews held after a refusal
          // when it names their account (page-refs.ts); a principal the
          // refs don't have releases nothing, and the account effect alone
          // moves them. An answer that didn't arrive goes to onError and
          // releases nothing, and the renewal keeps asking, so a hold ends
          // with the next answer.
          pageRefs.session(result.identity?.principal ?? null);
        }
        authentication.current = result;
        // The Inbox count follows the signed-in account from here, whatever
        // screen shows, so the inbox screen and the mark sender can report
        // to it before the library ever mounts.
        inboxCount.bind(result.identity?.principal ?? null);
        if (result.identity) warmForAccount();
        setMenuAccount(result.identity && { ...result.identity, ...accountMenu });
        const live = host.current;
        if (!live) {
          setAccount(result.identity);
          if (changed && result.identity) followRoute();
        } else {
          const resume = live.authRequired;
          if (live.acceptAuthentication(result)) {
            setAccount(result.identity);
            if (resume) void live.retryConnection();
          }
        }
      },
      onError: (error, { notice }) => {
        if (!alive) return;
        const banner = sessionCheckBanner(error, { notice });
        if (banner !== undefined) setSessionNotice({ message: banner, signIn: false });
        // An unanswered first check leaves the account unknown. Only the
        // host's answer can say that this visitor needs to sign in.
      },
    });
    auth.current = maintenance;
    // A tool call refused as signed out, or answered for another account
    // (signed-out-recovery.ts): after a refusal, what this tab remembers for
    // the account goes at once. Either way the session check decides who is
    // signed in now, and whichever account it names has its Projects asked
    // for. One check runs at a time, a refusal or
    // another account's answer during it runs it once more, and reruns are
    // capped, so a server that keeps refusing tool calls, or keeps answering
    // for someone else, can't loop the tab. When it ends, a Browse picker
    // waiting on a check that started after its walk's answer says to try
    // again if the account is the same, or that the check failed; an account
    // change already closed it.
    const recovery = new SignedOutRecovery({
      forget: forgetRefusedAccountData,
      // Rejects only when the session check didn't answer: the Projects
      // request after it doesn't change who is signed in. The same account's
      // are asked for afresh. Another account's join the request its first
      // screen made; over an open Page, which stays on screen for its own
      // account, this is the only one.
      check: async () => {
        const before = authentication.current?.identity?.principal ?? null;
        await maintenance.refresh();
        const now = authentication.current?.identity?.principal ?? null;
        if (alive && now) await projectList.request(now, { fresh: now === before }).catch(() => {});
      },
      done: ({ generation, outcome }) => {
        if (!alive) return;
        const principal = authentication.current?.identity?.principal ?? null;
        picker.settled({ principal, outcome, generation });
        projectWalk.settled({ principal, outcome, generation });
        // Every check that hears who is signed in asks for their Projects. The
        // list is still idle only when a refusal forgot them and the session
        // check didn't answer, or a refusal came as the last check ran.
        // Nothing else asks for them then.
        if (principal) projectList.abandon(principal);
      },
    });
    const stopSignedOut = observeSignedOut(() => {
      if (alive) recovery.refused();
    });
    accountHooks.otherAccount = () => {
      if (alive) recovery.otherAccount();
    };
    accountHooks.generation = () => recovery.generation;
    accountHooks.recovering = () => recovery.state.name !== "idle";
    const onPopState = () => {
      if (authentication.current?.identity) followRoute();
      else home(null, { historyMode: "none", refreshCatalog: false });
    };
    window.addEventListener("popstate", onPopState);
    // The first answer reaches onSession or onError like every later one,
    // which decide what to show; a refusal of a tab that was never signed in
    // shows the signed-out landing and nothing else.
    maintenance.refresh().catch(() => {});
    return () => {
      alive = false;
      stopSignedOut();
      accountHooks.otherAccount = () => {};
      accountHooks.generation = () => 0;
      accountHooks.recovering = () => false;
      recovery.stop();
      maintenance.stop();
      window.removeEventListener("popstate", onPopState);
      catalogRevision.current++;
      placementWatch.current?.stop();
      host.navigate();
      openHold.dispatch({ type: "left" });
      void host.close(host.current);
    };
  }, []);
  const treeProject = placement?.kind === "project" ? placement.project_id : null;
  const treePrincipal = account?.principal;
  useEffect(() => {
    if (!session || !treeProject || !treePrincipal) return;
    let active = true;
    let pending = false;
    const current = () =>
      active &&
      host.current === session &&
      !session.authRequired &&
      !session.hidden &&
      session.identity?.principal === treePrincipal &&
      authentication.current?.identity?.principal === treePrincipal;
    const refresh = async () => {
      if (!current() || pending) return;
      pending = true;
      try {
        const pages = await listProjectPages(tool, treeProject, { principal: treePrincipal });
        if (current()) setProjectPages({ pageId: session.pageId, pages });
      } catch (error) {
        // An unanswered request says nothing about the tree, so the rows
        // already shown stay. An answer (a refusal, another account) clears it.
        if (current() && !isUnansweredFailure(error)) setProjectPages(null);
      } finally {
        pending = false;
      }
    };
    void refresh();
    const stop = onListingReturn(refresh);
    return () => {
      active = false;
      stop();
    };
  }, [session, treeProject, treePrincipal]);
  // Go to over a Page in a Project walks that Project's Pages while it is
  // open. Another Project, account or a closed Go to closes that walk.
  const goToScope =
    (pickerOpen || railTree) && page && hasDocument(session) && placement?.kind !== "project"
      ? placement?.project_id
      : null;
  useEffect(() => {
    if (!goToScope || !treePrincipal) return;
    projectWalk.open(treePrincipal, goToScope);
    return () => void projectWalk.close();
  }, [goToScope, treePrincipal]);
  const dashboardScreen =
    !!account && !page && !opening && !projectOpen && !unopened && noAccess.name === "none";
  const isLibraryScreen =
    dashboardScreen &&
    index?.kind !== "trash" &&
    index?.kind !== "inbox" &&
    index?.kind !== "table" &&
    index?.kind !== "projects";
  const currentLibraryRoute = readPageRoute(location.href);
  const currentLibraryView = index?.library ?? libraryOf(currentLibraryRoute);
  // The Project a listing shows, when the header's search stays inside it:
  // search_pages scopes to a Project only for its owner (Library.tsx).
  const searchProject =
    isLibraryScreen && currentLibraryView.projectId
      ? (projects.find(
          (project) =>
            project.project_id === currentLibraryView.projectId && project.role === "owner",
        ) ?? null)
      : null;
  const projectSearchLabel = searchProject
    ? `Search in ${searchProject.title || "this Project"}`
    : null;
  const isHomeOverview =
    isLibraryScreen &&
    !dashboardQuery.trim() &&
    isPlainHomeLibrary(index?.kind ?? currentLibraryRoute.kind, currentLibraryView);
  // Where the header's New menu makes a Page (library-home.ts newPagePlace).
  const newPage = newPagePlace(
    isLibraryScreen && currentLibraryView.projectId !== NO_PROJECT
      ? currentLibraryView.projectId
      : null,
    projects,
  );
  // The dashboard's links, the same on every dashboard screen. A wide
  // viewport has them in the header; below that they take a line of their
  // own above the screen.
  const dashboardNav = dashboardScreen ? (
    <HomeListNav
      className={compactDashboardNav ? "dashboard-lists" : "header-home-lists"}
      compact={!compactDashboardNav}
      current={
        index?.kind === "trash"
          ? "trash"
          : !isLibraryScreen
            ? null
            : currentLibraryView.access === "shared"
              ? "shared"
              : isHomeOverview
                ? "home"
                : null
      }
      onHome={() => home(null)}
      onShared={() => {
        if (librarySearchBridge.current) librarySearchBridge.current.showShared();
        else home(null, { library: { ...LIBRARY_DEFAULTS, access: "shared" } });
      }}
      onTrash={showTrash}
    />
  ) : null;
  const showConnectAgent =
    dashboardScreen &&
    authentication.current?.accountControls === true &&
    authentication.current?.hasConnectedAgent === false;
  useEffect(() => {
    const principal = account?.principal;
    if (!isLibraryScreen || !principal || !localListing) return;
    dashboard.current = editorModule?.watchDashboard(principal, (id) => eligible(id, principal));
    return dashboard.current?.stop;
  }, [isLibraryScreen, account?.principal, localListing, editorModule]);
  // The library's skeleton waits on the account's Projects, so while it shows
  // with nothing asked, ask. Most navigations already have (refresh). The same
  // account signing back in has not, nor has All Pages opened from a Page
  // after a routine session check changed the account. While a recovery runs
  // it asks, or gives up, by itself.
  useEffect(() => {
    if (
      isLibraryScreen &&
      projectsStatus === "idle" &&
      !!account?.principal &&
      account.principal === authentication.current?.identity?.principal &&
      !accountHooks.recovering()
    )
      void refresh().catch(() => {});
  }, [isLibraryScreen, account?.principal, projectsStatus]);
  useEffect(() => {
    if (!isLibraryScreen) setDashboardQuery("");
  }, [isLibraryScreen, account?.principal]);
  useEffect(() => {
    if (!dashboardScreen) return;
    const focusSearch = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      )
        return;
      if (
        document.querySelector<HTMLElement>('dialog[open], [role="dialog"], [role="alertdialog"]')
      )
        return;
      event.preventDefault();
      headerSearchInput.current?.focus();
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [dashboardScreen]);
  const refreshHeaderInbox =
    dashboardScreen && (index?.kind === "trash" || index?.kind === "projects");
  useEffect(() => {
    if (!refreshHeaderInbox) return;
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
  }, [refreshHeaderInbox, inboxCount, account?.principal]);
  function onHeaderSearchChange(raw: string) {
    const value = clampPagesQuery(raw);
    setDashboardQuery(value);
    if (librarySearchBridge.current) {
      librarySearchBridge.current.change(value);
    } else if (value) {
      home(null, {
        refreshCatalog: false,
        library: { ...LIBRARY_DEFAULTS, query: value },
      });
    }
  }
  function onHeaderSearchSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (librarySearchBridge.current) {
      librarySearchBridge.current.submit(dashboardQuery);
    } else if (dashboardQuery) {
      home(null, {
        refreshCatalog: false,
        library: { ...LIBRARY_DEFAULTS, query: dashboardQuery },
      });
    }
  }
  const authorPicturesPageId =
    session && sharingAvailable(session) && session.identity?.principal === account?.principal
      ? session.pageId
      : undefined;
  const authorPictures = useCommentAuthorPictures(
    authorPicturesPageId,
    account?.principal,
    threads,
  );
  const liveProfiles = usePageProfiles(authorPicturesPageId, account?.principal, threads);
  // The Project whose content is open. A link to it there is no Project link
  // (current-page.ts); in an ordinary Page of the Project it still is.
  // projectOpen alone: it's set with the placement that finds the content and
  // cleared the moment another Page opens, while `placement` lingers until the
  // next session installs.
  const currentProjectId = projectOpen ?? null;
  const shownPreview = page
    ? null
    : visiblePreview(
        bootPreviewState,
        {
          pageId: routedPreviewId(),
          principal: account?.principal,
        },
        prepared,
      );
  // Opening with nothing of the new document to draw yet.
  const waiting =
    opening && !shownPreview && !session?.hidden && !(hasDocument(session) && page && editorModule);
  screen.current = {
    principal: account?.principal,
    waiting,
    index,
    projectOpen,
    opening,
    placement,
    unopened,
    noAccess,
  };
  // After every commit, once the editor below has drawn its blocks.
  const visit = host.generation;
  useEffect(() => {
    if (!waiting) openHold.dispatch({ type: "drawn", visit });
  });
  const linkHandler = useRef(followLink);
  linkHandler.current = followLink;
  useEffect(() => followAppLinks((link) => linkHandler.current(link)), []);
  // The screen's one banner region (screenBanners). The sign-in prompt,
  // access notice beside the Page, and the initial session gate show their own
  // messages with their actions.
  const banners = screenBanners({
    error,
    sessionNotice: account === undefined ? null : sessionNotice,
    page: page ? session : null,
  });
  // The owner's tab draws the Page's grid card images (card-capture.ts);
  // it watches the session for the owner's access itself.
  useEffect(() => (session ? editor.module?.captureCards?.(session) : undefined), [session]);
  // The address carries the open Page or Project's title as its slug (address-slug.ts).
  useEffect(
    () => (session ? followTitleInAddress(session, { projectId: projectOpen }) : undefined),
    [session, projectOpen],
  );
  useEffect(() => {
    if (!focusBlock || !session?.canWrite) return;
    const frame = requestAnimationFrame(() => {
      if (host.current !== session || !session.canWrite) return;
      const element = article.current?.querySelector<HTMLElement>(
        `[data-block-id="${CSS.escape(focusBlock)}"] wg-content`,
      );
      if (element) {
        const view = continuation.current === focusBlock ? editorFor(element) : null;
        continuation.current = null;
        // Wordgard's focus() keeps the editor's selection, which
        // placeContinuationCaret puts at the block's end; the element's own
        // focus() leaves the caret wherever the browser puts it. An editor
        // that already has focus keeps its caret: the title's hand-off
        // focuses a new block at once, and keys typed since have moved it.
        if (view) {
          if (document.activeElement !== element) editor.module!.placeContinuationCaret(view);
          view.focus();
        } else element.focus();
        releaseKeyboard.current?.();
        element.scrollIntoView({ block: "nearest" });
        setFocusBlock(null);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [focusBlock, session, page?.blocks.length]);
  /** New Page in Your items, as a local draft. One creation runs at a time,
   * placed or not (pageCreations in page-create-machine.ts). */
  async function create() {
    if (creations.pending || host.current?.authRequired) return;
    await creations.exclusive(() => createDraft());
  }
  /** New Page in Your items with the title Go to's field holds. */
  async function createNamed(title: string) {
    if (creations.pending || host.current?.authRequired) return;
    await creations.exclusive(() => createDraft(title));
  }
  async function createDraft(title = "") {
    setCreating(true);
    setError("");
    setPickerError("");
    const revision = host.navigate();
    const principal = authentication.current?.identity?.principal;
    try {
      // Creating persists a draft. A navigation or account change while the
      // editor downloads cancels it before anything is written.
      const loaded = await editor.readyWhile(() => navigationCurrent(revision, principal));
      if (!loaded) return;
      const { PageSession } = loaded;
      const next = await PageSession.create(
        { title: title || "Untitled" },
        {
          authentication: authentication.current,
          refreshSession: () => auth.current!.refresh(),
        },
      );
      if (!host.isCurrent(revision)) {
        await next.close();
        return;
      }
      releaseCurrent();
      writePageRoute(next.pageId);
      picker.close();
      setOpening(false);
      setNotice("");
      // The account's own views gain the new Page.
      listingCache.forgetOwnedViews();
      // An unnamed Page names itself first.
      if ((await install(next, revision, { focusEmpty: false })) && !title)
        setTitleFocusRequest(next);
      void refresh().catch(() => {});
    } catch (error) {
      if (host.isCurrent(revision) && !bannerShows(error)) {
        showError(error);
        setPickerError(failureMessage(error));
      }
    } finally {
      setCreating(false);
    }
  }
  /** New Page in a Project or under a Page (`{ project_id }` or
   * `{ parent_id }`), then open it. A cancellable draft like create(): a
   * navigation or account change before create_page writes nothing, and one
   * during it leaves the new Page closed (page-create-machine.ts). */
  async function createIn(placement: PagePlacement) {
    const principal = authentication.current?.identity?.principal;
    if (creations.pending || host.current?.authRequired || !principal) return;
    setCreating(true);
    setError("");
    setPickerError("");
    const revision = host.navigate();
    const current = () => navigationCurrent(revision, principal);
    try {
      const state = await creations.create({
        principal,
        placement,
        call: tool,
        current,
        // A new Page names itself first, like create()'s draft.
        open: (pageId) => open(pageId, { nameIt: !placement.starter }),
        refresh: () => {
          // The account's own views may gain the new Page.
          listingCache.forgetOwnedViews();
          return refresh({ fresh: true });
        },
      });
      if (state?.name === "failed" && current() && !bannerShows(state.cause)) {
        showError(state.cause);
        setPickerError(failureMessage(state.cause));
      }
    } finally {
      setCreating(false);
    }
  }
  async function copyLink(pageId = host.current?.pageId, path: string | null = null) {
    if (!pageId) return;
    try {
      const projectId =
        pageId === host.current?.pageId &&
        (projectOpen || (placement?.kind === "project" && placement.project_id));
      // The open Page's link carries its title's slug now, whether or not
      // the address has caught up with the title yet.
      const title = pageId === host.current?.pageId ? sessionTitle(host.current) : null;
      await navigator.clipboard.writeText(
        new URL(path ?? copyLinkPath(projectId || pageId, location.href, title), location.origin)
          .href,
      );
      setNotice("Link copied");
      if (documentDisclosure.current) documentDisclosure.current.open = false;
    } catch {
      setError(
        pageId === host.current?.pageId
          ? "Couldn't copy the link. You can copy it from the address bar."
          : "Couldn't copy the link. Open the page and copy its address.",
      );
    }
  }
  /** The visible "More page actions" button (desktop or phone header),
   * where focus goes back when the Move dialog closes. */
  function pageMenuButton() {
    return [
      ...document.querySelectorAll<HTMLButtonElement>('button[aria-label="More page actions"]'),
    ].find((button) => button.getClientRects().length > 0);
  }
  /** Move to…: only the Page's owner, signed in as that account, moves it.
   * The dialog starts where read_page says the Page is, asked here when the
   * shell doesn't know yet. Project content cannot be moved as a Page. */
  async function startMove() {
    const moving = host.current;
    if (!moving) return;
    if (
      moving.authRequired ||
      moving.identity?.principal !== authentication.current?.identity?.principal
    ) {
      setError("Sign in with this Page's original account to move it.");
      return;
    }
    let where = placement;
    // A draft the host hasn't registered isn't on the server to move yet.
    if (!where && moving.localPage?.registration && !moving.localPage.registered) {
      setError("Wait for this Page to sync before moving it.");
      return;
    }
    if (!where) {
      try {
        where = { ...(await pageLocation(tool, moving.pageId)), of: moving.pageId };
      } catch (error) {
        showError(error);
        return;
      }
      if (host.current !== moving) return;
      // The account may have changed while read_page was in flight; its
      // answer then isn't shown either.
      if (moving.identity?.principal !== authentication.current?.identity?.principal) {
        setError("Sign in with this Page's original account to move it.");
        return;
      }
      setPlacement(where);
    }
    if (where.kind === "project") {
      setError("A Project cannot be moved into another Project.");
      return;
    }
    const projectCrumb = where.breadcrumbs.find((crumb) => crumb.kind === "project");
    setContainerDialog({
      kind: "move",
      pageId: moving.pageId,
      title: page?.title,
      origin: moveOrigin(where),
      currentProject: where.project_id
        ? { project_id: where.project_id, title: projectCrumb?.title }
        : null,
    });
  }
  /** A move landed: the Page list, Projects and breadcrumbs follow it. */
  function moved(receipt: unknown) {
    if (
      !receipt ||
      typeof receipt !== "object" ||
      !("page_id" in receipt) ||
      typeof receipt.page_id !== "string"
    )
      return;
    const projectId = "project_id" in receipt ? receipt.project_id : undefined;
    setContainerDialog(null);
    const where = projectId
      ? projects.find((project) => project.project_id === projectId)?.title || "Project"
      : "Your items";
    setNotice(`Moved to ${where}`);
    // The Page and its sub-pages left one Project's views for another's, and
    // their Project labels changed.
    listingCache.forgetOwnedViews();
    void refresh({ fresh: true }).catch(() => {});
    const current = host.current;
    if (current && current.pageId === receipt.page_id)
      void pageLocation(tool, current.pageId).then(
        (value) => {
          if (host.current === current) setPlacement({ ...value, of: current.pageId });
        },
        () => {},
      );
  }
  /** A Project was created: list it and open it, reusing the creation receipt
   * when it already carries `document_id` so no extra `get_project` round trip runs. */
  function projectCreated(projectId: string, receipt?: unknown) {
    setContainerDialog(null);
    void refresh({ fresh: true }).catch(() => {});
    openProject(projectId, { project: projectFromReceipt(receipt) });
  }
  async function remove() {
    const deleting = host.current;
    if (!deleting) return;
    if (
      deleting.authRequired ||
      deleting.identity?.principal !== authentication.current?.identity?.principal
    ) {
      setError("Sign in with this Page's original account to move it to Trash.");
      return;
    }
    if (
      !confirm(
        "Move this Page to Trash? Collaborators lose access until you restore it from Trash.",
      )
    )
      return;
    try {
      if (
        !deleting.identity ||
        deleting.identity.principal !== authentication.current?.identity?.principal
      )
        throw Error("Sign in with this Page's original account to move it to Trash.");
      // The heads this tab shows guard the move: a peer's edit that lands first
      // refuses it (BROWSER_TRASH_GUARD in worker/tool-arguments.ts). A Page
      // the host stopped for its format has no heads the host can match.
      const trashed = await tool(
        "delete_page",
        trashArguments({
          pageId: deleting.pageId,
          principal: deleting.identity.principal,
          nonce: crypto.randomUUID(),
          heads: sessionFormatStopped(deleting)
            ? undefined
            : deleting.doc && editor.module!.pageHeads(deleting.doc),
        }),
      ).catch((error) => {
        throw moveToTrashError(error);
      });
      if (trashed?.superseded)
        throw Error("This Page changed before it could move to Trash. Try again.");
      const activeDeletion = host.current?.pageId === deleting.pageId ? host.current : null;
      if (activeDeletion || routedDocument() === deleting.pageId) {
        host.navigate();
        host.detach();
        resetDocumentUI();
        setOpening(false);
        writePageRoute(null, { replace: true });
      }
      // Leave through the host so Reload waits for the checkpoint and a
      // failed one keeps its recovery export.
      const closing = closeTrashedSessions(host, [deleting, activeDeletion], {
        onError: showError,
      });
      // A return to the library mustn't paint it from memory.
      listingCache.forget(deleting.pageId);
      setNotice("Moved to Trash");
      // The local catalog changes after the sessions close, so their final
      // checkpoint lands first; the refresh below lists the result.
      await closing;
      const grant = { grant: deleting.replicaKey, revision: deleting.access?.revision };
      // A draft the host never registered has no Trash entry, so move it to
      // the recovery archive instead of leaving it listed as saved locally.
      if (!deleting.localPage?.registered)
        await retireLocalPage(deleting.identity, deleting.pageId, { reason: "deleted", ...grant });
      // A registered Page keeps its local replica for restore. The host's
      // receipt says the Page is in this account's Trash, which it also
      // answers for a Page already there, so the entry records that and
      // leaves the library even when its pending edits never reached the
      // host (a Page whose format the host doesn't open never syncs).
      else if (inTrash(trashed))
        await markLocalPageTrashed(deleting.identity, deleting.pageId, grant).catch(showError);
      await refresh();
    } catch (error) {
      showError(error);
    }
  }
  async function projectDeleted(deletedProjectId: string, deletedDocumentId: string) {
    const route = readPageRoute(location.href);
    setContainerDialog(null);
    const deleting =
      deletedDocumentId && host.current?.pageId === deletedDocumentId ? host.current : null;
    const isCurrent =
      deletedProjectId &&
      (projectOpen === deletedProjectId ||
        (deletedDocumentId && host.current?.pageId === deletedDocumentId) ||
        (route.kind === "project" && route.projectId === deletedProjectId));
    if (isCurrent) {
      placementWatch.current?.stop();
      placementWatch.current = null;
      host.navigate();
      host.detach();
      resetDocumentUI();
      setProjectOpen(null);
      setPlacement(null);
      dispatchProjectDetails({ type: "reset", value: null });
      setProjectPages(null);
      setOpening(false);
      writePageRoute(null, { replace: true });
    }
    const closing = deleting
      ? closeTrashedSessions(host, [deleting], { onError: showError })
      : Promise.resolve();
    if (deletedDocumentId) listingCache.forget(deletedDocumentId);
    listingCache.forgetOwnedViews();
    setNotice("Project deleted");
    await closing;
    const identity = deleting?.identity ?? authentication.current?.identity;
    if (deletedDocumentId && identity?.principal) {
      const grant = deleting
        ? { grant: deleting.replicaKey, revision: deleting.access?.revision }
        : await purgeGrant(identity, deletedDocumentId);
      await retireLocalPage(identity, deletedDocumentId, {
        reason: "deleted",
        ...grant,
      }).catch(showError);
    }
    await refresh({ fresh: true });
  }
  async function signout() {
    try {
      await request("/api/auth/logout", { method: "POST" });
      await leaveSignedOut();
    } catch (error) {
      showError(error);
    }
  }
  /** The host has ended this browser's session: forget the account here. */
  async function leaveSignedOut() {
    // The device cache's removal lands before the page goes (bounded).
    const cleared = forgetAccountData();
    let failed;
    await host.close(host.current, { onError: (error) => (failed = error) });
    await cleared;
    if (failed) throw failed;
    location.href = "/pages";
  }
  function continueWriting() {
    if (!hasDocument(session) || host.current !== session) return;
    try {
      const within = (block: string, selector: string) =>
        article.current?.querySelector<HTMLElement>(
          `[data-block-id="${CSS.escape(block)}"] ${selector}`,
        );
      const id = editor.module!.writingContinuation(session, {
        editorOf: (block) => editorFor(within(block, "wg-content")),
        // BlockBoundary's notice for a block that threw while drawing.
        failed: (block) => !!within(block, "[data-block-error]"),
      });
      if (!id || host.current !== session) return;
      // The new paragraph takes focus a frame from now. On a phone a stand-in
      // field takes it during this tap, so the keyboard comes up, or stays up
      // (keyboard-handoff.ts). The timer covers a focus that never arrives.
      releaseKeyboard.current?.();
      const release = editor.module!.holdKeyboard(document, { open: true });
      const timer = setTimeout(release, 1000);
      releaseKeyboard.current = () => {
        clearTimeout(timer);
        release();
        releaseKeyboard.current = null;
      };
      activateBlock(id);
      continuation.current = id;
      setFocusBlock(id);
    } catch (error) {
      showError(error);
    }
  }
  function revealProgress(passage: import("./PageControls.tsx").ActivityPassage) {
    const marker = `[data-progress-id="${CSS.escape(passage.progress.progress_id)}"][data-progress-target="${passage.index}"]`;
    const element =
      article.current?.querySelector<HTMLElement>(marker) ??
      article.current?.querySelector<HTMLElement>(
        `[data-block-id="${CSS.escape(String(passage.block_id))}"]`,
      );
    element?.scrollIntoView({ block: "center", inline: "nearest" });
  }
  const [tableTitle, setTableTitle] = useState<string | undefined>();
  useEffect(() => {
    // /pages is headed "Pages", the product name, so its tab is the product
    // name alone rather than "Pages · Pages".
    document.title = brandTabTitle(
      page
        ? page.title || "Untitled"
        : index?.kind === "projects" && !projectOpen && !opening
          ? "Projects"
          : index?.kind === "inbox" && !projectOpen && !opening
            ? "Inbox"
            : index?.kind === "trash" && !projectOpen && !opening
              ? "Trash"
              : index?.kind === "table" && !projectOpen && !opening
                ? (tableTitle ?? "Table")
                : undefined,
    );
  }, [page?.title, index, projectOpen, opening, tableTitle]);
  // The open Page's title as this tab has it, over a listing's older copy.
  const ownTitle = <T extends { page_id: string }>(item: T) =>
    page && item.page_id === page.page_id ? { ...item, title: page.title } : item;
  const listedPages = mergePageListings(pickerFailed ? null : pickerSnapshot.items, localPages).map(
    ownTitle,
  );
  const projectWalkState = projectWalkSnapshot.state;
  const facts = useMemo(() => goToFacts(projects), [projects]);
  // The open Page's Project role, from get_project or list_projects.
  const placementRole = placement?.project_id
    ? (projectDetails.value?.project_id === placement.project_id && projectDetails.value.role) ||
      projects.find((project) => project.project_id === placement.project_id)?.role ||
      null
    : null;
  // The Project's owner and editors add Pages to it; a Page an editor adds
  // belongs to the Project owner. Viewers and commenters read the tree.
  // Moving and trashing stay with the owner (session.canDelete).
  const addsToProject =
    !!placement?.project_id &&
    !!session &&
    !session.authRequired &&
    session.pageId === host.current?.pageId &&
    session.identity?.principal === authentication.current?.identity?.principal &&
    (!!session.canDelete ||
      (!!session.canWrite && (placementRole === "owner" || placementRole === "editor")));
  const placementProject = placement?.project_id
    ? (projects.find((project) => project.project_id === placement.project_id) ??
      placement.breadcrumbs.find((crumb) => crumb.kind === "project"))
    : null;
  const projectPagesShown =
    !!placement?.project_id && !!page && projectPages?.pageId === page.page_id;
  const projectPagesList =
    projectPagesShown && projectPages
      ? projectPages.pages.filter((item) => item.project_id === placement.project_id).map(ownTitle)
      : [];
  // The Pages of the open document's Project, for Go to's Project group and
  // the rail's tree. Over a Project's own content they are the tree's list,
  // and show once the tree does; over a Page they are the Project's walk.
  const projectGroup: {
    project_id: string;
    title?: string;
    own?: boolean;
    pages: readonly import("./rail-tree.ts").RailTreePage[] | null;
    failed?: boolean;
  } | null =
    placement?.project_id && (placement.kind !== "project" || projectPagesShown)
      ? {
          project_id: placement.project_id,
          title: placementProject?.title,
          ...(placement.kind === "project"
            ? { own: true, pages: projectPagesList }
            : {
                pages:
                  (projectWalkState.name === "ready" || projectWalkState.name === "refreshing") &&
                  projectWalkState.principal === account?.principal
                    ? projectWalkSnapshot.items.map(ownTitle)
                    : null,
                failed: projectWalkState.name === "failed",
              }),
        }
      : null;
  const shownAccountName = displayAccountName(menuAccount);
  const usage = quotaUsage(quota);
  // On Home and /pages, where New Page is the main action. A Page or Project
  // already open still saves, so neither shows it.
  const libraryKind = page ? null : (index?.kind ?? readPageRoute(location.href).kind);
  const limitBanner = libraryKind === "home" || libraryKind === "pages" ? quotaBanner(usage) : null;
  const openComments = threads.filter((thread) => thread.state === "open").length;
  const recoveryDownload = recoveryDownloadAction(localRecoveries, downloadDraft);
  // The page menu: Document actions on desktop, the ⋯ menu on phones. A run
  // of entries with one `group` is one section of it.
  const pageActions: PageMenuAction[] = session
    ? [
        session.canWrite && {
          key: "formatting",
          group: "view",
          label: toolbarOpen ? "Hide formatting" : "Show formatting",
          icon: Type,
          kbd: "Alt F10",
          attributes: {
            "aria-expanded": toolbarOpen,
            "aria-controls": "page-formatting",
            "aria-keyshortcuts": "Alt+F10",
          },
          run: () => {
            showFormatting(!toolbarOpen, !toolbarOpen);
            if (toolbarOpen)
              documentDisclosure.current?.querySelector<HTMLElement>("summary")?.focus();
          },
        },
        { key: "copy-link", group: "copy", label: "Copy link", icon: Link, run: () => copyLink() },
        !projectOpen &&
          placement?.kind !== "project" &&
          editorModule?.copyMarkdownAction(session, (message) => {
            if (host.current !== session) return;
            if (documentDisclosure.current) documentDisclosure.current.open = false;
            setNotice(message);
          }),
        {
          key: "sources",
          group: "page",
          label: "Sources",
          icon: Database,
          run: () => {
            const trigger = pageActionsTrigger();
            if (documentDisclosure.current) documentDisclosure.current.open = false;
            openSources(null, trigger);
          },
        },
        projectDetails.name === "failed" && {
          key: "retry-project-access",
          group: "page",
          label: "Retry Project access",
          icon: RotateCcw,
          run: () => loadProjectDetails(session, projectDetails.projectId),
        },
        recoveryDownload && { ...recoveryDownload, group: "page", icon: Download },
        session.canRestore && {
          key: "restore",
          group: "page",
          label: "Restore from Trash",
          icon: RotateCcw,
          run: restoreCurrent,
        },
        // Project content cannot be moved as a Page. Until read_page says
        // where the Page is, Move to… asks when chosen (startMove).
        session.canDelete &&
          !projectOpen &&
          placement?.kind !== "project" && {
            key: "move",
            group: "page",
            label: "Move to…",
            icon: FolderInput,
            run: startMove,
          },
        addsToProject &&
          placement.kind !== "project" && {
            key: "new-sub-page",
            group: "page",
            label: "New sub-page",
            icon: FilePlus,
            run: () => createIn({ parent_id: session.pageId }),
          },
        // read_page never answers for a Page the host stopped for its format,
        // so its placement stays unknown and the host decides.
        session.canDelete &&
          !projectOpen &&
          (placement
            ? placement.kind !== "project"
            : (sessionFormatStopped(session) ||
                (session.localPage?.registration && !session.localPage.registered)) &&
              !session.authRequired &&
              session.identity?.principal === authentication.current?.identity?.principal) && {
            key: "trash",
            group: "danger",
            label: "Move to Trash",
            icon: Trash2,
            danger: true,
            run: remove,
          },
        (() => {
          const deleteProjectId =
            projectOpen || (placement?.kind === "project" ? placement.project_id : null);
          const ownsProject =
            placementRole === "owner" ||
            (projectDetails.value?.project_id === deleteProjectId &&
              projectDetails.value.role === "owner");
          return (
            !!deleteProjectId &&
            session.canDelete &&
            ownsProject &&
            !session.authRequired &&
            !!session.identity?.principal &&
            session.identity?.principal === authentication.current?.identity?.principal && {
              key: "delete-project",
              group: "danger",
              label: "Delete Project…",
              icon: Trash2,
              danger: true,
              run: () => {
                if (documentDisclosure.current) documentDisclosure.current.open = false;
                setContainerDialog({
                  kind: "delete-project",
                  projectId: deleteProjectId,
                  documentId: session.pageId,
                  title:
                    (projectDetails.value?.project_id === deleteProjectId &&
                      projectDetails.value.title) ||
                    placementProject?.title ||
                    page?.title ||
                    "Untitled",
                });
              },
            }
          );
        })(),
      ].filter((action): action is PageMenuAction => !!action)
    : [];
  // The header's Go to field names the Project a Page is in. A Project's own
  // content is titled with the Project's name already.
  const fieldProject = (placement?.kind !== "project" && placementProject?.title) || "";
  const fieldProjectAccent =
    fieldProject && placement?.project_id
      ? groupAccent({ key: `project:${placement.project_id}` }).accent
      : null;
  const brand = readDeploymentBrand();
  const recoveryState = session?.recoveryCapture?.state;
  const openPicker = () => {
    setPickerError("");
    picker.open(authentication.current?.identity?.principal ?? null);
  };
  const buildUpdate = useBuildUpdate({
    session,
    editorUnavailable: editorUnavailable && !!account,
  });
  const body = (
    <div
      className={page || (opening && shownPreview) ? "app has-document" : "app"}
      onKeyDownCapture={formattingShortcut}
    >
      <header className={dashboardScreen ? "app-header dashboard-header" : "app-header"}>
        <div className="header-navigation">
          <a
            href="/"
            className="brand"
            // On a phone the mark and the switcher beside it are one corner
            // too small to aim between, so with a Page open both open Go to,
            // which lists the way home.
            aria-haspopup={account && page && phoneHeader ? "dialog" : undefined}
            aria-expanded={account && page && phoneHeader ? pickerOpen : undefined}
            onClick={
              !account
                ? undefined
                : page && phoneHeader
                  ? (event) => {
                      if (!isPlainNavigation(event)) return;
                      event.preventDefault();
                      openPicker();
                    }
                  : home
            }
          >
            <img className="brand-mark" src={brand.mark} alt="" width={24} height={24} />
            <img
              className="brand-mark brand-mark-dark"
              src={brand.markDark}
              alt=""
              width={24}
              height={24}
            />
            {brand.name}
          </a>
          {!compactDashboardNav && dashboardNav}
          {account && page && (
            <button
              className="subtle-button pages-trigger document-switcher"
              // The name ends with the words a wide window shows on it.
              aria-label={`Go to, ${fieldProject ? `${fieldProject}, ` : ""}${page.title || "Untitled"}`}
              title="Go to"
              onClick={openPicker}
              aria-haspopup="dialog"
              aria-expanded={pickerOpen}
            >
              {editorModule && (
                <>
                  <Search className="go-to-field-icon" size={15} aria-hidden="true" />
                  <span className="go-to-field-label" aria-hidden="true">
                    {fieldProject && (
                      <>
                        {fieldProjectAccent && (
                          <span
                            className="go-to-field-dot"
                            data-accent={fieldProjectAccent}
                            aria-hidden="true"
                          />
                        )}
                        <span className="go-to-field-project">{fieldProject}</span>
                        <span className="go-to-field-separator"> / </span>
                      </>
                    )}
                    <b>{page.title || "Untitled"}</b>
                  </span>
                </>
              )}
              <ChevronDown className="document-switcher-chevron" size={14} aria-hidden="true" />
            </button>
          )}
        </div>
        {dashboardScreen && (
          <form
            className="index-search header-search"
            role="search"
            onSubmit={onHeaderSearchSubmit}
          >
            <label className="picker-search library-search">
              <Search size={17} aria-hidden="true" />
              <input
                ref={headerSearchInput}
                aria-label={projectSearchLabel ?? "Search Pages"}
                aria-keyshortcuts="/"
                placeholder={projectSearchLabel ?? "Search Pages & Projects"}
                type="search"
                enterKeyHint="search"
                value={dashboardQuery}
                onChange={(event) => onHeaderSearchChange(event.target.value)}
              />
              {dashboardQuery ? (
                <button
                  type="button"
                  className="icon-button header-search-clear"
                  aria-label="Clear search"
                  onClick={() => {
                    onHeaderSearchChange("");
                    headerSearchInput.current?.focus();
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              ) : (
                <kbd className="library-search-key" aria-hidden="true">
                  /
                </kbd>
              )}
            </label>
          </form>
        )}
        <div className="header-actions">
          <BuildUpdateAction controller={buildUpdate} compact={phoneHeader} />
          {showConnectAgent && (
            <Button asChild variant="outline" className="header-connect-link bg-card">
              <a href="/connect" target="_blank" rel="noopener noreferrer" title="Connect agent">
                <Bot size={15} aria-hidden="true" />
                <span className="header-connect-label">
                  Connect<span className="header-connect-suffix"> agent</span>
                </span>
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            </Button>
          )}
          {dashboardScreen && (
            // The one way to make something from a dashboard screen. The
            // account menu's disclosure (AccountMenu.tsx), with two choices.
            <details className="header-new" ref={newDisclosure}>
              <summary className={buttonVariants({ className: "header-create-button" })}>
                <Plus size={16} aria-hidden="true" />
                <span className="header-create-label">New</span>
              </summary>
              <div className="menu-popover">
                <button
                  type="button"
                  disabled={creating || newPage.kind === "unknown"}
                  onClick={() => {
                    if (newDisclosure.current) newDisclosure.current.open = false;
                    if (newPage.kind === "project")
                      void createIn({ project_id: newPage.project.project_id });
                    else void create();
                  }}
                >
                  <FilePlus size={16} aria-hidden="true" />
                  <span className="header-new-label">
                    {newPage.kind === "unknown"
                      ? projectsStatus === "loading" || projectsStatus === "idle"
                        ? "Checking access…"
                        : "Page unavailable"
                      : newPage.kind === "outside"
                        ? "Loose Page"
                        : "Page"}
                    {newPage.kind === "project" && (
                      <span className="header-new-where">
                        {" "}
                        in {newPage.project.title || "this Project"}
                      </span>
                    )}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (newDisclosure.current) newDisclosure.current.open = false;
                    setContainerDialog({ kind: "create" });
                  }}
                >
                  <FolderInput size={16} aria-hidden="true" /> Project
                </button>
              </div>
            </details>
          )}
          {dashboardScreen && inbox.name !== "unavailable" && (
            <InboxLink
              waiting={
                inbox.name === "counted" && inbox.principal === account.principal
                  ? inbox.waiting
                  : 0
              }
              active={index?.kind === "inbox"}
              onOpen={() => {
                if (index?.kind !== "inbox") navigateIndex("inbox");
              }}
            />
          )}
          {hasDocument(session) && page && editorModule && (
            <div className="document-meta">
              <div className="document-controls">
                <editorModule.PageControls
                  phone={phoneHeader}
                  session={session}
                  project={
                    projectOpen || (placement?.kind === "project" && placement.project_id)
                      ? (projectDetails.value ?? {
                          project_id: projectOpen ?? placement!.project_id!,
                          role: projectDetails.name === "failed" ? "unavailable" : "unknown",
                        })
                      : null
                  }
                  tool={tool}
                  inheritedProject={
                    placement?.project_id ? placementProject?.title || "Project" : null
                  }
                  actions={pageActions}
                  followingKey={followState.name === "following" ? followState.targetKey : null}
                  onToggleFollow={toggleFollow}
                  onReveal={revealProgress}
                  commands={pageCommands}
                  activityDisclosure={activityDisclosure}
                  actionsDisclosure={documentDisclosure}
                >
                  <button
                    ref={commentsButton}
                    className="subtle-button comments-toggle"
                    aria-label="Comments"
                    aria-describedby="open-comment-count"
                    aria-expanded={commentsOpen}
                    aria-controls="page-comments"
                    onClick={toggleComments}
                  >
                    <MessageSquare size={18} aria-hidden="true" />
                    <span>Comments</span>
                    <span id="open-comment-count" className="sr-only">
                      {openComments} open {openComments === 1 ? "comment" : "comments"}
                    </span>
                    {openComments > 0 && <span className="comment-count">{openComments}</span>}
                  </button>
                </editorModule.PageControls>
              </div>
              <div className="document-status">
                {(session.statusKey !== "saved" || !banners.some(hidesSavedIndicator)) && (
                  <editorModule.SaveStatus
                    status={session.status}
                    statusKey={session.statusKey}
                    compact={phoneHeader}
                  />
                )}
                {session.statusRetry && (
                  <button
                    className="subtle-button"
                    onClick={() => session.retryConnection({ retryReceipt: true })}
                  >
                    Retry
                  </button>
                )}
              </div>
            </div>
          )}
          <AccountMenu
            account={menuAccount}
            signedIn={!!account}
            controls={authentication.current?.accountControls === true}
            usage={usage}
            onShowPages={() => openIndex(readPageRoute(PAGES_PATH))}
            onSignOut={signout}
            onSignedOut={() => void leaveSignedOut().catch(showError)}
          />
        </div>
      </header>
      {/* Sticks under the header: the pinned toolbar, reload strip, and page-level chrome banners. */}
      <div className="status-stack" ref={statusStack}>
        {page && <div id="page-formatting" className="toolbar-host" ref={setToolbar} />}
        <BuildUpdate
          controller={buildUpdate}
          principal={authentication.current?.identity?.principal}
          onOpenPage={(id) => void open(id)}
        />
        {account && hasDocument(session) && page && editorModule?.PageNotices && (
          <editorModule.PageNotices
            session={session}
            recoveryState={recoveryState}
            onDownloadDraft={(record) => downloadDraft(record)}
            onReloadAccess={() => reloadAccess()}
            onSaveRecoveryCopy={saveRecoveryCopy}
            onRestoreCurrent={restoreCurrent}
            onShowTrash={showTrash}
            onSchemaReload={() => reloadGate.reload({ acceptCheckpoints: true })}
          />
        )}
        {account && limitBanner && (
          <Notice
            variant="strip"
            tone={usage?.level === "full" ? "warning" : "neutral"}
            role="status"
            className="quota-banner"
            actions={
              usage?.level === "full" &&
              libraryKind === "home" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openIndex(readPageRoute(PAGES_PATH))}
                >
                  Review Pages
                </Button>
              )
            }
          >
            <p>{limitBanner}</p>
          </Notice>
        )}
        {banners.map((message) => (
          <Notice
            key={message}
            variant="strip"
            tone={isConnectionWarning(message) ? "warning" : "error"}
            className="app-error"
          >
            {message === PAGE_RECONNECTING
              ? reconnectingCopy(!!session?.canWrite, !!session?.canComment)
              : message}
          </Notice>
        ))}
      </div>
      {compactDashboardNav && dashboardNav}
      {notice && (
        <p className="app-notice" role="status">
          {notice}
        </p>
      )}
      {account === undefined ? (
        <SessionGate
          errorMessage={sessionNotice ? sessionNotice.message : null}
          href={location.href}
          onReload={() => location.reload()}
        />
      ) : !account ? (
        <WelcomeScreen />
      ) : (
        <>
          <ShellDialogs
            tool={tool}
            picker={{
              open: pickerOpen,
              pages: listedPages,
              loading: pickerLoading,
              waiting: pickerSnapshot.state.name === "loading",
              facts,
              projectGroup,
              currentId: page?.page_id,
              onClose: () => picker.close(),
              onOpen: (id, options) => {
                // A match in another Page's text opens that Page at the
                // match's heading, as the library's does.
                if (options?.anchor) headingScroll.request(id, options.anchor);
                return open(id, options);
              },
              onCreate: create,
              onCreateNamed: (title) => void createNamed(title),
              search: { call: tool, principal: account?.principal },
              createProject:
                addsToProject && placement?.project_id
                  ? { project_id: placement.project_id, title: placementProject?.title }
                  : null,
              onCreateInProject: (projectId) => createIn({ project_id: projectId }),
              onTrash: showTrash,
              // Go to's All Pages is the full list; Home is the brand link.
              onOpenIndex: (kind) =>
                kind === "pages" ? openIndex(readPageRoute(PAGES_PATH)) : navigateIndex(kind),
              projects,
              currentProjectId: projectOpen,
              onOpenProject: (id) => openProject(id),
              onCreateProject: () => setContainerDialog({ kind: "create" }),
              creating: creating || !!session?.authRequired,
              error: pickerError,
              goTo: !!page && hasDocument(session),
              phone: phoneHeader && !!page && hasDocument(session),
              rail: editorModule,
              children:
                pickerOpen &&
                page &&
                hasDocument(session) &&
                editorModule &&
                ((query, showMore, matches, lead) => (
                  <editorModule.GoToPage
                    query={query}
                    matchLimit={matches.limit}
                    onShowAllMatches={matches.expand}
                    status={matches.status}
                    session={session}
                    openComments={openComments}
                    onClose={() => picker.close()}
                    onNavigate={() => dispatchFollow({ type: "userScrolled" })}
                    // A wide window has Comments and Share in its header.
                    onComments={phoneHeader ? () => commentsOpen || toggleComments() : undefined}
                    onShare={phoneHeader ? () => pageCommands.current?.share() : undefined}
                    onMore={phoneHeader ? showMore : undefined}
                    lead={lead}
                  />
                )),
              more:
                pickerOpen && phoneHeader && page && hasDocument(session) && editorModule
                  ? {
                      title: page.title || "Untitled",
                      render: () => (
                        <editorModule.PageActionsList
                          session={session}
                          actions={pageActions}
                          onClose={() => picker.close()}
                          onActivity={(count) => pageCommands.current?.activity(count)}
                        />
                      ),
                    }
                  : null,
            }}
            dialog={containerDialog}
            returnFocus={pageMenuButton}
            onCloseDialog={() => setContainerDialog(null)}
            onCreated={projectCreated}
            onMoved={moved}
            onDeleted={projectDeleted}
          />
          {hasDocument(session) && page && editorModule ? (
            <editorModule.PageWorkspace
              editor={editorModule}
              session={session}
              page={page}
              threads={threads}
              accountPrincipal={account?.principal ?? null}
              article={article}
              titleInput={titleInput}
              titleFocusRequest={titleFocusRequest}
              currentSession={() => host.current}
              onClearTitleFocus={(request) =>
                setTitleFocusRequest((current) => (current === request ? null : current))
              }
              followState={followState}
              onDispatchFollow={dispatchFollow}
              onToggleFollow={toggleFollow}
              projectOpen={projectOpen}
              headingScroll={headingScroll}
              onError={setError}
              onShowError={showError}
              placement={placement}
              placementProject={placementProject}
              projectPagesShown={projectPagesShown}
              projectPagesList={projectPagesList}
              addsToProject={addsToProject}
              railTree={{ pages: projectGroup?.pages ?? null, failed: projectGroup?.failed }}
              projects={projects}
              onRailTree={setRailTree}
              onHome={() => home(null)}
              onTrash={showTrash}
              onNewProject={() => setContainerDialog({ kind: "create" })}
              creating={creating}
              onOpenPage={open}
              onOpenTable={openTable}
              onCreateIn={createIn}
              tool={tool}
              onOtherAccount={() => accountHooks.otherAccount()}
              activeBlockId={active}
              toolbar={toolbar}
              toolbarOpen={toolbarOpen}
              phoneHeader={phoneHeader}
              onActivateBlock={activateBlock}
              onFocusBlock={setFocusBlock}
              onContinueWriting={continueWriting}
              onGoTo={openPicker}
              panels={panels}
              inbox={inbox}
              inboxCount={inboxCount}
              inboxMarks={inboxMarks}
            />
          ) : session?.hidden ? (
            <Suspense
              fallback={
                <main className="welcome">
                  <p role="status">Loading…</p>
                </main>
              }
            >
              <LazyRetiredPage
                session={session}
                recoveries={localRecoveries}
                onDownload={downloadDraft}
                onRetry={() => void session.retryRetirement()}
                onHome={() => home(null)}
              />
            </Suspense>
          ) : opening ? (
            shownPreview ? (
              <PagePreview
                preview={shownPreview}
                // On a cold link, competing downloads delay the first live
                // document on constrained connections. Keep boot lazy.
                executableImageRef={
                  preview.origin === "library" ? editorModule?.prepareExecutableImage : undefined
                }
                pageId={routedDocument()}
                projectId={currentProjectId}
              />
            ) : (
              <OpeningScreen />
            )
          ) : unopened && unopened.principal === account.principal ? (
            <Suspense
              fallback={
                <main className="welcome">
                  <p role="status">Loading…</p>
                </main>
              }
            >
              <LazyUnopenedPage
                key={`${unopened.pageId}:${unopened.principal}`}
                pageId={unopened.pageId}
                principal={unopened.principal}
                request={(url) => request(url).then(sharingAccessResponse)}
                tool={tool}
                onTrashed={(pageId) => {
                  // A return to the library mustn't paint it from memory.
                  listingCache.forget(pageId);
                  home(null, { historyMode: "replace" });
                  setNotice("Moved to Trash");
                }}
                onOpenTrash={showTrash}
                onHome={() => home(null)}
              />
            </Suspense>
          ) : noAccess.name === "shown" ? (
            <Suspense
              fallback={
                <main className="welcome">
                  <p role="status">Loading…</p>
                </main>
              }
            >
              <LazyNoAccess
                key={`${noAccess.kind}:${noAccess.targetId}:${noAccess.principal}`}
                kind={noAccess.kind}
                accountName={shownAccountName}
                organizations={menuAccount?.organizations}
                signInHref={account ? signInHref(location) : undefined}
                onHome={(event) => home(event)}
              />
            </Suspense>
          ) : projectOpen ? (
            <main className="welcome">
              <button
                type="button"
                className="subtle-button"
                onClick={() => openProject(projectOpen, { historyMode: "none" })}
              >
                Retry opening Project
              </button>
              <a href={PROJECTS_PATH}>Back to Projects</a>
            </main>
          ) : index?.kind === "projects" ? (
            <Suspense fallback={<main className="page-library index-view" aria-busy="true" />}>
              <ProjectsIndex
                key={index.visit}
                tool={tool}
                principal={index.principal}
                requestProjects={() => projectList.request(index.principal)}
                onNavigate={navigateIndex}
                onOpenProject={(id) => openProject(id)}
                onProjectCreated={projectCreated}
                onError={reportListing(index.visit, index.principal)}
                onRetry={retryListing}
              />
            </Suspense>
          ) : index?.kind === "inbox" ? (
            <Suspense fallback={<main className="page-library index-view" aria-busy="true" />}>
              <Inbox
                key={index.visit}
                tool={tool}
                principal={index.principal}
                canWrite={index.canWrite}
                view={index.inbox}
                count={inboxCount}
                marks={inboxMarks}
                onNavigate={navigateIndex}
                onViewChange={followInbox(index.visit)}
                onOpen={(id, link) =>
                  void open(id, { slug: link?.slug ?? null, thread: link?.thread ?? null })
                }
                onError={reportListing(index.visit, index.principal)}
                onRetry={retryListing}
                onOtherAccount={() => accountHooks.otherAccount()}
              />
            </Suspense>
          ) : index?.kind === "table" && index.tableId ? (
            editorModule ? (
              <editorModule.LiveTablePage
                key={index.tableId}
                tableId={index.tableId}
                onHome={(event) => home(event)}
                onTitle={setTableTitle}
              />
            ) : (
              <main className="page-library index-view" aria-busy="true" />
            )
          ) : index?.kind === "trash" ? (
            <Suspense fallback={<main className="page-library index-view" aria-busy="true" />}>
              <LazyTrashView
                key={index.visit}
                tool={tool}
                askTables={trashedTables}
                principal={account.principal}
                identity={authentication.current?.identity}
                onHome={() => home(null)}
                onOpen={(id, link) => open(id, { slug: link?.slug ?? null })}
                onRestored={async () => {
                  listingCache.forgetOwnedViews();
                  setNotice("Page restored");
                  await refresh().catch(() => {});
                }}
                onPurged={async () => {
                  setNotice("Page deleted permanently");
                  await refresh().catch(() => {});
                }}
                onEmptied={async ({ deletedIds, partial }) => {
                  if (!partial && deletedIds.length > 0) setNotice("Trash emptied");
                  await refresh().catch(() => {});
                }}
              />
            </Suspense>
          ) : (
            <Library
              key={index?.visit ?? "address"}
              tool={tool}
              principal={index?.principal ?? account.principal}
              view={index?.library ?? libraryOf(readPageRoute(location.href))}
              home={(index?.kind ?? readPageRoute(location.href).kind) === "home"}
              onHome={() => home(null)}
              projects={projects}
              projectsStatus={projectsStatus}
              canWrite={authentication.current?.canWrite === true}
              drafts={localPages}
              creating={creating}
              onViewChange={index ? followLibrary(index.visit, index.principal) : followAddress}
              onOpen={(id, link) => {
                // A match in the text opens its Page at the match's heading.
                const anchor = link?.anchor ?? null;
                if (anchor) headingScroll.request(id, anchor);
                void open(id, { fromLibrary: true, slug: link?.slug ?? null, anchor });
              }}
              onOpenTable={openTable}
              onCreate={create}
              onStarter={
                authentication.current?.canWrite && projectsReady && !projects.length
                  ? (starter) => createIn({ starter })
                  : undefined
              }
              onCreateInProject={(projectId) => void createIn({ project_id: projectId })}
              onTrash={showTrash}
              inboxCount={inboxCount}
              searchBridge={librarySearchBridge}
              onQuerySync={setDashboardQuery}
              headerCreate
              onWarm={warmEditor}
              onError={index ? reportListing(index.visit, index.principal) : reportAddressListing}
              onRetry={retryListing}
              onRefreshProjects={({ fresh = false } = {}) => {
                const current = authentication.current?.identity?.principal;
                if (current && current === (index?.principal ?? account.principal))
                  void projectList.request(current, { fresh }).catch(() => {});
              }}
              onAnswer={({ quota: value, principal: answeredBy }) => {
                // Checked when the answer lands: the account may have changed
                // since this library mounted.
                const current = authentication.current?.identity?.principal;
                if (answeredBy && answeredBy !== current) {
                  // The cookie belongs to someone else now (another window
                  // signed in). The session check settles who.
                  accountHooks.otherAccount();
                  return;
                }
                if ((index?.principal ?? account.principal) === current) setQuota(value);
              }}
            />
          )}
        </>
      )}
      {/* The hover card for links to other Pages and to Projects, in Page
          blocks and comments alike. Loaded with page-editor.ts since those
          links only render once a Page opens. */}
      {editorModule?.PageLinkCard && (
        <editorModule.PageLinkCard
          refs={pageRefs}
          currentPageId={session?.pageId ?? null}
          currentProjectId={currentProjectId}
          onOpenRoute={openRoute}
        />
      )}
    </div>
  );
  // Page blocks and comments read what's open, whose own links get no glyph.
  return (
    <CurrentPage.Provider value={session?.pageId ?? null}>
      <CurrentProject.Provider value={currentProjectId}>
        <ViewerProfile.Provider value={menuAccount}>
          <LiveProfiles.Provider value={liveProfiles}>
            <CommentAuthorPictures.Provider value={authorPictures}>
              {body}
            </CommentAuthorPictures.Provider>
          </LiveProfiles.Provider>
        </ViewerProfile.Provider>
      </CurrentProject.Provider>
    </CurrentPage.Provider>
  );
}

// A render page never mounts the app (bootRenderPage, above).
if (!render)
  createRoot(document.getElementById("root")!).render(
    <ScreenBoundary>
      <App />
    </ScreenBoundary>,
  );
