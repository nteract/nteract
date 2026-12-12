import { onListingReturn } from "./listing-return.ts";
import { browserSessionResponse, sharingAccessResponse } from "./response-values.ts";
import "./tailwind.css";
import React, {
  Suspense,
  lazy,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  ChevronDown,
  FilePlus,
  FolderInput,
  LogOut,
  Link,
  MessageSquare,
  MessageSquarePlus,
  Database,
  Plug,
  RotateCcw,
  Search,
  Type,
  Trash2,
  UserRound,
  Unplug,
  X,
} from "lucide-react";
import { useCommentAuthorPictures } from "./comment-author-pictures.ts";
import { sharingAvailable } from "./sharing-access.ts";
import { CommentAuthorPictures, ProfilePicture, ViewerProfile } from "./ProfilePicture.tsx";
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
import {
  INBOX_PATH,
  LIBRARY_DEFAULTS,
  PROJECTS_PATH,
  clampPagesQuery,
  inboxPath,
  isIndexRoute,
  isLibraryRoute,
  libraryBase,
  libraryPath,
  copyLinkPath,
  pageTitleSlug,
  readPageRoute,
  savedScroll,
  shownThread,
  writePageRoute,
  writeRoute,
  isPlainNavigation,
  mergePageListings,
} from "../shared/routes.ts";
import { brandTabTitle, readDeploymentBrand } from "./brand.ts";
import { maintainBrowserSession } from "./browser-session.ts";
import { earlyConnectAnswer, requestSession } from "./early-session.ts";
import { PagePreview } from "./PagePreview.tsx";
import { PageBlocks, ScreenBoundary } from "./BlockBoundary.tsx";
import { BootPreview, visiblePreview } from "./boot-preview.ts";
import { HeadingScroll } from "./heading-scroll.ts";
import { followTitleInAddress, sessionTitle } from "./address-slug.ts";
import { openPageWithRetry } from "./page-open.ts";
import { editorFor } from "./editor-focus.ts";
// The cold Page preview and the live editor share these prose rules.
import "./wordgard-prose.css";
import { moveOrigin } from "./container-dialog-machine.ts";
import { Breadcrumbs, ProjectChip } from "./ProjectView.tsx";
import { pageCreations, type PagePlacement } from "./page-create-machine.ts";
import { InboxLink, Library } from "./Library.tsx";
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
import { listingCache } from "./listing-cache.ts";
import { PageRefs } from "./page-refs.ts";
import { provideChitRefs } from "./chit-refs.ts";
import { CurrentPage, CurrentProject } from "./current-page.ts";
import { PickerWalk } from "./picker-walk.ts";
import { SignedOutRecovery } from "./signed-out-recovery.ts";
import { ProjectList } from "./project-list.ts";
import { quotaNotice } from "./quota.ts";
import { AppearanceControls } from "./AppearanceControls.tsx";
import "./style.css";
import "./card-image.css";
import { focusCreatedPageTitle, titleHandsOffToBody } from "./title-navigation.ts";
import { BuildUpdate, BuildUpdateAction, buildMonitor, useBuildUpdate } from "./BuildUpdate.tsx";
import { LazyDialogBoundary } from "./LazyDialogBoundary.tsx";
import { formatRefused, sessionFormatStopped, trashArguments } from "./unopened-page.ts";
import { SessionGate } from "./SessionGate.tsx";
import { NO_ACCESS_INITIAL, noAccessRefusal, noAccessStep } from "./no-access.ts";
import { reloadGate } from "./build-freshness.ts";
import { EditorLoader } from "./editor-loader.ts";
import { editorBoot, preloadWasm } from "./wasm-preload.ts";
import { SessionHost } from "./session-host.ts";
import { Store, useStore } from "./store.ts";
import { focusReturnTarget } from "./focus-return.ts";
import { timer } from "rxjs";
import { MOBILE_EDITOR_QUERY, trackVisualViewport } from "./visual-viewport.ts";
import { glideSettings, gridRequested, marginRequested } from "./feature-flags.ts";
import { writeDisplayMode } from "./display-mode.ts";
import { bootRenderPage, takeRenderRoute } from "./render-route.ts";

import type { PageSession } from "./session.ts";
import type { InboxView, LibraryView, PageRoute } from "../shared/routes.ts";
import type { LibraryProject, LibraryProps } from "./Library.tsx";
import type { CapturedMobilePassage } from "./mobile-passage.ts";
import type { CommentThread } from "./CommentsPanel.tsx";
import type { TitleInputState, TitleInputEvent, TitleSnapshot } from "./title-selection.ts";
import type { NoAccessState } from "./no-access.ts";

function hasDocument(
  session: PageSession | null,
): session is PageSession & { readonly doc: NonNullable<PageSession["doc"]> } {
  return !!session?.doc;
}

type Project = LibraryProject & { role: string };
type ScreenKind = "home" | "pages" | "projects" | "inbox";
type Visit = {
  kind: ScreenKind;
  principal: string | null;
  visit: number;
  library: LibraryView;
  inbox?: InboxView;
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
type Placement = Awaited<ReturnType<typeof pageLocation>>;
type Unopened = { pageId: string; principal: string };
type Owner = { principal: string; displayName?: string; email?: string; [key: string]: unknown };
type BrowserAccount = { identity: Owner | null; canWrite?: boolean; accountControls?: boolean };
type MenuAccount = Owner & { organizations?: string[]; picture?: string };
type Composer = import("./comment-composer.ts").CommentComposer;
type ContainerDialog =
  | { kind: "create" }
  | ({ kind: "move" } & Pick<
      React.ComponentProps<typeof import("./MoveDialog.tsx").MoveDialog>,
      "pageId" | "title" | "origin" | "currentProject"
    >)
  | { kind: "delete-project"; projectId: string; documentId: string; title: string };

const loadAccountDialogs = () => import("./AccountDialogs.tsx");
const lazyDialog = <P extends object>(
  pick: (module: Awaited<ReturnType<typeof loadAccountDialogs>>) => React.ComponentType<P>,
) => lazy(() => loadAccountDialogs().then((module) => ({ default: pick(module) })));

const LazyTrashView = lazy(() =>
  import("./TrashView.tsx").then((module) => ({ default: module.TrashView })),
);
const LazyPagePicker = lazy(() =>
  import("./PagePicker.tsx").then((module) => ({ default: module.PagePicker })),
);
const LazyProjectCreator = lazyDialog((module) => module.ProjectCreator);
const LazyConnectedAgents = lazyDialog((module) => module.ConnectedAgents);
const LazyMoveDialog = lazyDialog((module) => module.MoveDialog);
const LazyDeleteProjectDialog = lazyDialog((module) => module.DeleteProjectDialog);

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
type Target = { reveal?: boolean; id: string; state: string; request: number; source: string };
type HistoryMode = "push" | "replace" | "none";
type OpenOptions = {
  focus?: boolean;
  historyMode?: HistoryMode;
  nameIt?: boolean;
  projectId?: string | null;
  project?: Project | null;
  anchor?: string | null;
  slug?: string | null;
  thread?: string | null;
};

/** Extract a usable `Project` record from a `create_project` receipt when it
 * already carries `document_id`, so opening the newly created Project skips a
 * redundant `get_project` round trip. */
function projectFromReceipt(receipt: unknown): Project | null {
  if (!receipt || typeof receipt !== "object") return null;
  const candidate = receipt as Partial<Project>;
  if (
    typeof candidate.project_id !== "string" ||
    !candidate.project_id ||
    typeof candidate.document_id !== "string" ||
    !candidate.document_id
  )
    return null;
  return {
    ...candidate,
    project_id: candidate.project_id,
    document_id: candidate.document_id,
    role: candidate.role ?? "owner",
  } as Project;
}
type WithoutSession<E> = E extends unknown ? Omit<E, "session"> : never;
type ShellTitleEvent = WithoutSession<TitleInputEvent>;
type TitleSelection = TitleSnapshot & {
  session: PageSession;
  input: HTMLInputElement;
  direction: HTMLInputElement["selectionDirection"];
};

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

const IDLE_COMPOSER_STORE = new Store(
  Object.freeze({ state: Object.freeze({ name: "idle" }), composer: null, body: "" }),
);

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
// boot on a Page, Project content and Home (/), Home at low priority; on the
// index routes (/pages, /projects) the first Page open or creation starts it
// (wasm-preload.ts editorBoot, which theme.js reads too). A Page session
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
  // Home warms the editor code. Only opening or creating a Page needs its styles.
  loadStyles: () => import("./wordgard.css"),
  checkBuild: () => render || buildMonitor.check(),
});
if (editorBoot(readPageRoute(location.href)).start) editor.start();
// The routed Page's read-only preview from the head script's discovery
// (boot-preview.ts). Read at boot, before a session can take that request.
// The shell reports the session, navigation, failed opens and the live Page
// to it; once retired it stays retired for this load.
const bootPreview = new BootPreview();
{
  const previewId = routedPreviewId();
  if (previewId) bootPreview.start(previewId, earlyConnectAnswer(previewId));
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
// App is mounted.
const accountHooks = { otherAccount: () => {}, generation: () => 0 };
// The account's Projects, one list_projects request shared by the library's
// Project filter, the Browse picker, Move to… and /projects.
const projectList = new ProjectList({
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
const picker = new PickerWalk({
  walk: ({ signal }) => listAllPages(tool, { signal }),
  seed: (principal) => listingCache.read(principal, LIBRARY_DEFAULTS),
  report: (message) => pickerHooks.report(message),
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
// So is the Comments panel's Next waiting thread control, loaded when the
// panel shows a thread while threads wait or the count is unknown. Its chunk
// failing to load draws no control: the Page beside it stays up, where a
// rejected import would reach ScreenBoundary and replace it.
const NextWaiting = lazy(() => import("./NextWaiting.tsx").catch(() => ({ default: () => null })));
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
  const cleared = device ? listingCache.clearDevice() : (listingCache.clear(), Promise.resolve());
  projectList.reset();
  picker.forget();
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
  pageRefs.refused();
}
const NO_PROJECTS: readonly Project[] = Object.freeze([]);
// How long a new thread's passage stays emphasized after the inline composer
// sends it.
const CREATED_FLASH_MS = 1600;
// The sessions this tab owns. The reload gate follows them from here.
const host = new SessionHost<PageSession>();
reloadGate.watch(host);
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
const editorFailed = (state: ReturnType<typeof editor.store.snapshot>) => state.name === "failed";
// The build banner already asks for a reload when the editor can't load.
const bannerShows = (error: unknown) =>
  !!error && typeof error === "object" && "code" in error && error.code === "EDITOR_UNAVAILABLE";

function App() {
  const accountDisclosure = useDismissibleDisclosure(),
    documentDisclosure = useDismissibleDisclosure(),
    activityDisclosure = useDismissibleDisclosure();
  const [account, setAccount] = useState<Owner | null | undefined>(undefined),
    [menuAccount, setMenuAccount] = useState<MenuAccount | null>(null),
    [, paint] = useState(0),
    [error, setError] = useState(""),
    // The session check's banner: { message, signIn } or null.
    [sessionNotice, setSessionNotice] = useState<ReturnType<typeof sessionAnswerNotice>>(null),
    [notice, setNotice] = useState(""),
    // This browser's local catalog for the account (local-catalog.ts), as
    // the last refresh read it. The library and the picker show its drafts.
    [localPages, setLocalPages] = useState<Awaited<ReturnType<typeof listLocalPages>>>([]),
    [trashOpen, setTrashOpen] = useState(false),
    // A Page the host refused to open for its document format, with no
    // session: { pageId, principal } for its stopped screen, or null.
    [unopened, setUnopened] = useState<Unopened | null>(null),
    // A Page or Project open the host refused because this account can't
    // read it (no-access.ts): its screen, or `none`.
    [noAccess, dispatchNoAccess] = useReducer(noAccessStep, NO_ACCESS_INITIAL),
    // list_pages' `quota` for the signed-in account, from the library's
    // latest answer, or null.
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
    // The Connected agents dialog, opened from the account menu.
    [agentsOpen, setAgentsOpen] = useState(false),
    // The host advertised account controls but its list route answered 404,
    // as an older ingress does: the menu stops offering them.
    [agentsMissing, setAgentsMissing] = useState(false);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null),
    [toolbarOpen, setToolbarOpen] = useState(false),
    [active, setActive] = useState<string | null>(null),
    [sidePanel, setSidePanel] = useState<"sources" | "comments" | null>(null),
    [pickingParagraph, setPickingParagraph] = useState(false),
    [sourceSelection, setSourceSelection] = useState<{ id: string | null } | null>(null),
    [target, setTarget] = useState<Target | null>(null),
    // The passage under the pointer, so the comments list can mark its row.
    [hoveredThread, setHoveredThread] = useState<string | null>(null),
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
  const commentsOpen = sidePanel === "comments";
  const sourcesOpen = sidePanel === "sources";
  const statusStack = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const stack = statusStack.current;
    const app = stack?.parentElement;
    if (!sidePanel || !stack || !app) return;
    const measure = () => app.style.setProperty("--status-stack-height", `${stack.offsetHeight}px`);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(stack);
    return () => {
      observer?.disconnect();
      app.style.removeProperty("--status-stack-height");
    };
  }, [sidePanel]);
  const sourceOpener = useRef<HTMLElement | null>(null);
  function setCommentsOpen(open: boolean) {
    if (open) setPickingParagraph(false);
    setSidePanel((current) => (open ? "comments" : current === "comments" ? null : current));
  }
  const bootPreviewState = useStore(bootPreview.store);
  const editorUnavailable = useStore(editor.store, editorFailed);
  // The Inbox count, for the Comments panel's Next waiting thread control:
  // loaded while threads wait or the count is unknown.
  const inbox = useStore(inboxCount.store);
  // The account's Projects, once list_projects answered for this account.
  const projectState = useStore(projectList.store);
  const projectsReady =
    !!account?.principal && projectState.principal === account.principal && projectState.ready;
  const projects = projectsReady ? projectState.projects : NO_PROJECTS;
  // The Browse picker: open while its machine is, for the signed-in account.
  // Latch it mounted after its first open so closing keeps <dialog> connected
  // while native `close()` restores focus to the switcher trigger.
  const pickerSnapshot = useStore(picker.store);
  const pickerOpen = pickerSnapshot.state.name !== "closed";
  const [pickerMounted, setPickerMounted] = useState(false);
  useEffect(() => {
    if (pickerOpen) setPickerMounted(true);
  }, [pickerOpen]);
  const pickerLoading =
    pickerSnapshot.state.name === "loading" || pickerSnapshot.state.name === "refreshing";
  const pickerFailed =
    pickerSnapshot.state.name === "failed" || pickerSnapshot.state.name === "checking";
  // Rendered only beside a session; handlers read editor.module when they run.
  const editorModule = editor.module;
  const [followState, setFollowState] = useState<
    import("./follow-mode-machine.ts").FollowModeState
  >({ name: "idle" });
  const followPageId = session?.pageId ?? null;
  useEffect(() => {
    const step = editor.module?.stepFollowMode;
    setFollowState((current) =>
      step ? step(current, { type: "pageChanged" }).state : { name: "idle" },
    );
  }, [followPageId]);
  function dispatchFollow(event: import("./follow-mode-machine.ts").FollowModeEvent) {
    const step = editor.module?.stepFollowMode;
    if (!step) return;
    setFollowState((current) => step(current, event).state);
  }
  function toggleFollow(participant: import("./PageActivity.tsx").PresenceParticipant) {
    const mod = editor.module;
    if (!mod?.stepFollowMode) return;
    const outlineItemId = mod.resolveFollowOutlineItem?.(session?.doc, participant) ?? null;
    const next = mod.stepFollowMode(followState, {
      type: "toggle",
      targetKey: participant.key,
      blockId: participant.blockId,
      outlineItemId,
    });
    setFollowState(next.state);
    if (next.effect?.type === "scrollToTarget") {
      mod.scrollToFollowTarget?.(article.current, {
        blockId: next.effect.blockId,
        outlineItemId: next.effect.outlineItemId,
        doc: session?.doc,
      });
    }
  }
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
      index: Visit | null;
      projectOpen: string | null;
      trashOpen: boolean;
      opening: boolean;
      placement: Placement | null;
      unopened: Unopened | null;
      noAccess: NoAccessState;
    } | null>(null),
    article = useRef<HTMLElement | null>(null),
    // The block id when focusBlock came from "Continue writing": its caret
    // goes at the end of the block (placeContinuationCaret), not at its start.
    continuation = useRef<string | null>(null),
    titleInput = useRef<HTMLInputElement | null>(null),
    // The title value this tab last showed and its selection as native
    // cursors, so a peer's edit can put the caret back on its side.
    titleSelection = useRef<TitleSelection | null>(null),
    // The title input's composition state (title-selection.ts). The ref is
    // read by event handlers; the state re-renders the value an IME shows.
    titleCompositionRef = useRef<TitleInputState | null>(null),
    activeBlock = useRef<string | null>(null),
    commentsButton = useRef<HTMLButtonElement | null>(null),
    readingCommentButton = useRef<HTMLButtonElement | null>(null),
    pressedPassage = useRef<CapturedMobilePassage | null>(null),
    readingComment = useRef(false),
    composerRef = useRef<Composer | null>(null),
    headerSearchInput = useRef<HTMLInputElement | null>(null),
    librarySearchBridge = useRef<NonNullable<LibraryProps["searchBridge"]>["current"] | null>(null);
  screen.current = { index, projectOpen, trashOpen, opening, placement, unopened, noAccess };
  // The inline comment composer. Instantiated once the editor chunk loads and
  // outlives Pages; resetDocumentUI resets it, and a send that settles after
  // the reset is ignored by its key.
  if (!composerRef.current && editorModule?.CommentComposer) {
    composerRef.current = new editorModule.CommentComposer({
      send: (current, body) => {
        const session = host.current;
        if (!hasDocument(session) || !current) throw Error("Page closed");
        return editorModule.sendCommentDraft(session, current.draft, body);
      },
      focusComposer: () =>
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLElement>('#comment-popover [role="textbox"]')
            ?.focus({ preventScroll: true }),
        ),
      // Keyboard closes only; pointer dismissals leave focus where the
      // pointer put it. The draft's block may be gone by now.
      returnFocus: (current) =>
        requestAnimationFrame(() =>
          (readingComment.current && readingCommentButton.current
            ? readingCommentButton.current
            : focusReturnTarget(article.current, {
                blockIds: [current?.draft.blockId, activeBlock.current],
                title: titleInput.current,
              })
          )?.focus({ preventScroll: true }),
        ),
      flash: (threadId) =>
        setTarget({ id: threadId, state: "open", request: performance.now(), source: "created" }),
    });
  }
  const composer = composerRef.current;
  const composerState = useStore(composer ? composer.store : IDLE_COMPOSER_STORE);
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
    const closing = host.closingPages();
    const refreshProjectsAfterClose = retitledProjectOnLeave.current && closing.length > 0;
    retitledProjectOnLeave.current = false;
    // A failure leaves the Project filter empty and everything else usable.
    // Defer `list_projects` behind a closing session only when this tab just
    // renamed a Project; leaving a regular Page refreshes Projects immediately.
    if (listProjects && !refreshProjectsAfterClose)
      void projectList.request(identity.principal, { fresh }).catch(() => {});
    const local = await listLocalPages(identity).catch(() => []);
    const stillCurrent = () =>
      identity.principal === authentication.current?.identity?.principal &&
      revision === catalogRevision.current;
    if (!stillCurrent()) return;
    setLocalPages(local);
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
          if (stillCurrent()) setLocalPages(latest);
        })
        .catch(() => {});
  };
  function activateBlock(id: string | null) {
    setActive(id);
  }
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
  useEffect(() => {
    if (!pickingParagraph) return;
    if (!session?.canComment) {
      setPickingParagraph(false);
      return;
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPickingParagraph(false);
      }
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [pickingParagraph, session?.canComment]);
  function resetDocumentUI() {
    setPickingParagraph(false);
    pressedPassage.current = null;
    readingComment.current = false;
    setActive(null);
    setToolbarOpen(false);
    composerRef.current?.reset();
    setTarget(null);
    setSidePanel(null);
    setSourceSelection(null);
    setFocusBlock(null);
    continuation.current = null;
    setTitleFocusRequest(null);
    setLocalRecoveries([]);
  }
  // Every banner sentence for a failed action comes from failureMessage, so
  // an unreachable server reads the same wherever it surfaced.
  const showError = (error: unknown) => setError(failureMessage(error));
  /** Leave the installed Page. It keeps syncing until its receipt (bounded)
   * so leaving never drops a save; the host tracks the close. */
  function releaseCurrent(options?: { restore?: boolean }) {
    // A return to the library paints the title this tab last showed, its own
    // rename or a peer's, over the one it remembered. A Page the host deleted
    // or stopped sharing leaves what this tab remembers instead.
    const leaving = host.current;
    const leavingProjectId =
      screen.current?.projectOpen ??
      (screen.current?.placement?.kind === "project" ? screen.current.placement.project_id : null);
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
    bootPreview.dispatch({ type: "installed" });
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
        setPlacement((shown) => shown ?? value);
        if (value.project_id && project?.project_id !== value.project_id)
          void loadProjectDetails(next, value.project_id);
        if (value.kind === "project" && value.project_id) {
          // Only disclosed Project metadata may canonicalize a legacy document link.
          setProjectOpen(value.project_id);
          writePageRoute(value.project_id, {
            replace: true,
            slug: pageTitleSlug(sessionTitle(next)) ?? pageTitleSlug(project?.title),
            thread: shownThread(next.pageId, location.href),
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
  /** Open a Page. `nameIt` is for a Page just created: focus its title
   * rather than its empty body. `slug` is the Page's title slug when the
   * link that opened it knew the title, so the address shows it at once.
   * Project routes resolve their content document inside the same fenced
   * navigation, without rewriting the address. */
  async function open(
    id: string | null,
    {
      focus = false,
      historyMode = "push",
      nameIt = false,
      projectId = null,
      project: initialProject = null,
      anchor = null,
      slug = null,
      thread = null,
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
      });
    headingScroll.navigated(projectId ?? id);
    bootPreview.dispatch({ type: "navigated", pageId: projectId ?? id });
    picker.close();
    setNotice("");
    setUnopened(null);
    dispatchNoAccess({ type: "cleared" });
    setProjectOpen(projectId);
    if (id && host.current?.pageId === id) {
      const placed = screen.current?.placement;
      if (placed?.kind === "project" && placed.project_id) {
        setProjectOpen(placed.project_id);
        writePageRoute(placed.project_id, {
          replace: true,
          slug: pageTitleSlug(sessionTitle(host.current)),
          thread: thread ?? shownThread(id, location.href),
        });
      }
      return;
    }
    const controller = new AbortController();
    const revision = host.navigate(controller);
    setError("");
    setOpening(true);
    releaseCurrent();
    try {
      // A quick Back may revisit a replica whose final local checkpoint is
      // still flushing. Wait only for that same Page, never an unrelated one.
      const principal = authentication.current?.identity?.principal;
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
      const { PageSession } = loaded;
      const next = await openPageWithRetry(
        () =>
          PageSession.open(pageId, {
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
      if (host.isCurrent(revision)) bootPreview.dispatch({ type: "refused" });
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
    headingScroll.navigated(null);
    bootPreview.dispatch({ type: "navigated", pageId: null });
    releaseCurrent();
    setAccount(authentication.current?.identity ?? null);
    setError("");
    setNotice("");
    setOpening(false);
    picker.close();
    setTrashOpen(false);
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
  function openProject(
    projectId: string,
    {
      historyMode = "push",
      anchor = null,
      project = null,
      slug = null,
      thread = null,
    }: OpenOptions = {},
  ) {
    if (host.current && placement?.kind === "project" && placement.project_id === projectId) {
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
        });
      headingScroll.navigated(projectId);
      setProjectOpen(projectId);
      return;
    }
    return open(null, { projectId, project, historyMode, anchor, slug, thread });
  }
  /** A link in Page content to another Page or Project (HeadingAnchors). */
  function openRoute(
    route: import("./PageLinkCard.tsx").PageLinkRoute & { slug?: string | null },
    anchor?: string | null,
  ) {
    if (route.kind === "page") {
      headingScroll.request(route.pageId, anchor);
      void open(route.pageId, { anchor, slug: route.slug ?? null });
    } else if (route.kind === "project") {
      headingScroll.request(route.projectId, anchor);
      void openProject(route.projectId, { anchor, slug: route.slug ?? null });
    }
  }
  /** Show an index route (readPageRoute's `projects`, `pages` or `inbox`). */
  function openIndex(route: PageRoute, { historyMode = "push" } = {}) {
    if (!isIndexRoute(route)) return;
    home(null, { historyMode: "none", refreshCatalog: false });
    if (historyMode !== "none") writeRoute(route.path, { replace: historyMode === "replace" });
    setIndex({
      ...listingVisit(route.kind, route.kind === "pages" ? route.library : undefined),
      inbox: route.kind === "inbox" ? route.inbox : undefined,
    });
  }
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
      setIndex((current) => (current?.visit === visit ? { ...current, library } : current));
      writeRoute(libraryPath(libraryBase(route), library), { replace, state: { pageId: null } });
    };
  /** The library's view at an address no visit owns: after a Page closed
   * without navigating (moved to Trash, say), / shows the library. */
  const libraryOf = (route: PageRoute) =>
    isLibraryRoute(route) ? route.library : LIBRARY_DEFAULTS;
  const followAddress = (library: LibraryView, { replace }: { replace?: boolean } = {}) => {
    const route = readPageRoute(location.href);
    if (host.current || !isLibraryRoute(route)) return;
    writeRoute(libraryPath(libraryBase(route), library), { replace, state: { pageId: null } });
  };
  const reportAddressListing = (message: string) => {
    if (!host.current && isLibraryRoute(readPageRoute(location.href))) setError(message);
  };
  const retryListing = (retry: () => void) => {
    setError("");
    retry();
  };
  function showTrash() {
    home(null, { refreshCatalog: false });
    setTrashOpen(true);
  }
  async function reopen(id: string, { restore = false } = {}) {
    // Access changed on the host; open a fresh session for the current grant.
    host.navigate();
    releaseCurrent({ restore });
    await open(id, { historyMode: "none" });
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
      !shown.trashOpen &&
      !shown.unopened &&
      shown.noAccess.name === "none" &&
      (shown.index?.kind === "home" || shown.index?.kind === "pages") &&
      shown.index.principal === authentication.current?.identity?.principal
    );
  }
  function followRoute() {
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
    // Replace keeps the address canonical when an older /s/ link opened it.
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
    else {
      host.navigate();
      releaseCurrent();
      setOpening(false);
      setError("This Page link is not valid.");
    }
    // The Projects index requests its first page through the same ProjectList
    // after its route chunk mounts, even if the local catalog has finished.
    void refresh({ listProjects: route.kind !== "projects" }).catch((error) => {
      if (!host.current) showError(error);
    });
  }
  // Publish the visual viewport's edges for the mobile bar and header.
  useEffect(() => trackVisualViewport(), []);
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
        bootPreview.dispatch({ type: "session", principal: result.identity?.principal ?? null });
        const changed = authentication.current?.identity?.principal !== result.identity?.principal;
        if (changed) {
          host.navigate();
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
          setLocalPages([]);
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
    // signed in now. When it answers with the same account, the account's
    // Projects are asked for again. One check runs at a time, a refusal or
    // another account's answer during it runs it once more, and reruns are
    // capped, so a server that keeps refusing tool calls, or keeps answering
    // for someone else, can't loop the tab. When it ends, a Browse picker
    // waiting on a check that started after its walk's answer says to try
    // again if the account is the same, or that the check failed; an account
    // change already closed it.
    const recovery = new SignedOutRecovery({
      forget: forgetRefusedAccountData,
      // Rejects only when the session check didn't answer: the Projects
      // request after it doesn't change who is signed in.
      check: async () => {
        const before = authentication.current?.identity?.principal ?? null;
        await maintenance.refresh();
        const now = authentication.current?.identity?.principal ?? null;
        if (alive && now && now === before)
          await projectList.request(now, { fresh: true }).catch(() => {});
      },
      done: ({ generation, outcome }) => {
        if (alive)
          picker.settled({
            principal: authentication.current?.identity?.principal ?? null,
            outcome,
            generation,
          });
      },
    });
    const stopSignedOut = observeSignedOut(() => {
      if (alive) recovery.refused();
    });
    accountHooks.otherAccount = () => {
      if (alive) recovery.otherAccount();
    };
    accountHooks.generation = () => recovery.generation;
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
      recovery.stop();
      maintenance.stop();
      window.removeEventListener("popstate", onPopState);
      catalogRevision.current++;
      placementWatch.current?.stop();
      host.navigate();
      void host.close(host.current);
    };
  }, []);
  const page = session?.snapshot(),
    threads: CommentThread[] = page?.comments ?? [];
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
  const dashboardScreen =
    !!account && !page && !opening && !projectOpen && !unopened && noAccess.name === "none";
  const isLibraryScreen =
    dashboardScreen && !trashOpen && index?.kind !== "inbox" && index?.kind !== "projects";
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
  const refreshHeaderInbox = dashboardScreen && (trashOpen || index?.kind === "projects");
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
  const authorPictures = useCommentAuthorPictures(
    session && sharingAvailable(session) && session.identity?.principal === account?.principal
      ? session.pageId
      : undefined,
    account?.principal,
    threads,
  );
  const [linkedThread, setLinkedThread] = useState<{
    pageId?: string;
    projectId?: string;
    id: string | null;
    reveal?: boolean;
  }>(() => {
    const route = readPageRoute(location.href);
    return {
      pageId: route.kind === "page" ? route.pageId : undefined,
      projectId: route.kind === "project" ? route.projectId : undefined,
      id: new URL(location.href).searchParams.get("thread"),
      reveal: savedScroll() === null,
    };
  });
  // The linked thread opens once its Page or Project's comments are in. With
  // `reveal`, its passage comes into view once: the block editor holding it
  // scrolls to it when it draws (WordgardEditor), and a block thread or a
  // detached one scrolls to its block here.
  useEffect(() => {
    if (
      !linkedThread.id ||
      !session ||
      !(
        (linkedThread.pageId && linkedThread.pageId === session.pageId) ||
        (linkedThread.projectId && linkedThread.projectId === projectOpen)
      )
    )
      return;
    const thread = threads.find((item) => item.id === linkedThread.id);
    if (!thread) return;
    const { reveal } = linkedThread;
    setTarget({
      id: thread.id,
      state: thread.state,
      request: performance.now(),
      source: "passage",
      reveal,
    });
    if (reveal) revealBlock(thread);
    setCommentsOpen(true);
    setLinkedThread({ id: null });
  }, [linkedThread, projectOpen, session, threads]);
  const targetedThreadState = target && threads.find((thread) => thread.id === target.id)?.state;
  // Resolving clears the passage. Reopening a selected thread from history
  // keeps it highlighted until it is resolved again or another thread is selected.
  useEffect(() => {
    if (!targetedThreadState || targetedThreadState === target.state) return;
    setTarget((current) => {
      if (current !== target) return current;
      return targetedThreadState === "open" ? { ...current, state: "open" } : null;
    });
  }, [target, targetedThreadState]);
  // The Project whose content is open. A link to it there is no Project link
  // (current-page.ts); in an ordinary Page of the Project it still is.
  // projectOpen alone: it's set with the placement that finds the content and
  // cleared the moment another Page opens, while `placement` lingers until the
  // next session installs.
  const currentProjectId = projectOpen ?? null;
  const shownPreview = page
    ? null
    : visiblePreview(bootPreviewState, {
        pageId: routedPreviewId(),
        principal: account?.principal,
      });
  // The screen's one banner region (screenBanners). The sign-in prompt,
  // access notice beside the Page, and the initial session gate show their own
  // messages with their actions.
  const banners = screenBanners({
    error,
    sessionNotice: account === undefined ? null : sessionNotice,
    page: page ? session : null,
  });
  useEffect(() => {
    if (!titleFocusRequest) return;
    const frame = requestAnimationFrame(() => {
      focusCreatedPageTitle(titleInput.current, titleFocusRequest, host.current);
      setTitleFocusRequest((request) => (request === titleFocusRequest ? null : request));
    });
    return () => cancelAnimationFrame(frame);
  }, [titleFocusRequest, session]);
  // React writes a peer's title into the focused input, which moves the
  // caret to the end. Resolve the selection's cursors in the new document.
  const shownTitle = page?.title;
  const [titleComposing, setTitleComposing] = useState<string | null>(null);
  // A composition belongs to the Page it began on.
  useEffect(() => {
    titleCompositionRef.current = null;
    setTitleComposing(null);
  }, [session]);
  // The owner's tab draws the Page's grid card images (card-capture.ts);
  // it watches the session for the owner's access itself.
  useEffect(() => (session ? editor.module?.captureCards?.(session) : undefined), [session]);
  // The address carries the open Page or Project's title as its slug (address-slug.ts).
  useEffect(
    () => (session ? followTitleInAddress(session, { projectId: projectOpen }) : undefined),
    [session, projectOpen],
  );
  function composing() {
    const state = titleCompositionRef.current;
    return !!state && !!editor.module?.composingTitle(state, session);
  }
  function titleBase() {
    const seen = titleSelection.current;
    return seen?.session === session ? seen : null;
  }
  // Every title input event goes through one transition (titleInput in
  // title-selection.ts); its effect runs here.
  function titleEvent(event: ShellTitleEvent, input: HTMLInputElement) {
    const module = editor.module;
    if (!module || !session) return;
    const { state, effect } = module.titleInput(
      titleCompositionRef.current ?? module.TITLE_IDLE,
      "base" in event ? { ...event, session } : event,
    );
    titleCompositionRef.current = state;
    setTitleComposing(
      state.phase === "composing" && module.composingTitle(state, session) ? state.value : null,
    );
    if (effect?.type !== "commit") return;
    try {
      commitTitle(input, effect.base);
    } catch (error) {
      showError(error);
    }
  }
  // One title keystroke, or a finished composition, read against the
  // revision the input showed and written to the current document. When a
  // peer's change React hadn't shown yet was kept, the input shows the merged
  // title with the caret carried across, so it matches a revision again.
  function commitTitle(input: HTMLInputElement, base: TitleSnapshot | null) {
    const module = editor.module;
    if (!module || !hasDocument(session)) return;
    const value = input.value;
    const plan = module.titleChange(session.doc, base, value, input.selectionStart!);
    if (!plan) return;
    session.change((doc) => module.writeTitle(doc, plan.edits));
    if (session.doc.title !== value) {
      input.value = session.doc.title ?? "";
      input.setSelectionRange(plan.caret, plan.caret);
    }
    rememberTitleSelection(input);
  }
  function rememberTitleSelection(input = titleInput.current) {
    const module = editor.module;
    // While an IME composes, the snapshot stays on the revision it began on.
    if (!input || !session || !module || composing()) return;
    const previous = titleSelection.current;
    const snapshot = module.titleSnapshot(
      session.doc,
      previous?.input === input && previous.session === session ? previous : null,
      input.value,
      input.selectionStart!,
      input.selectionEnd!,
    );
    if (snapshot)
      titleSelection.current = { ...snapshot, input, session, direction: input.selectionDirection };
  }
  useLayoutEffect(() => {
    const input = titleInput.current,
      seen = titleSelection.current;
    if (!input || shownTitle === undefined) return;
    if (
      seen?.input === input &&
      seen.session === session &&
      seen.value !== shownTitle &&
      session?.doc?.title === shownTitle &&
      !composing() &&
      document.activeElement === input
    ) {
      const next = editor.module?.resolveTitleSelection(session.doc, seen.cursors);
      if (next) input.setSelectionRange(next.start, next.end, seen.direction ?? undefined);
    }
    rememberTitleSelection(input);
  }, [shownTitle, session]);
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
    await creations.exclusive(createDraft);
  }
  async function createDraft() {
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
        { title: "Untitled" },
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
      if (await install(next, revision, { focusEmpty: false })) setTitleFocusRequest(next);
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
        where = await pageLocation(tool, moving.pageId);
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
          if (host.current === current) setPlacement(value);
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
  // Comment on a selection opens the inline composer beside it. Readers
  // without comment access get the thread list instead.
  function openReadingDraft(passage: CapturedMobilePassage | null) {
    const activeComposer = composerRef.current;
    if (!activeComposer) return;
    let opened = false;
    // Mount the rich textbox and focus it during the tap that chose the
    // passage. Safari can decline to open the keyboard from a later frame.
    flushSync(() => {
      opened = passage
        ? activeComposer.start(passage.draft, passage.quote)
        : activeComposer.reopen();
      if (!opened) return;
      readingComment.current = true;
      setPickingParagraph(false);
      const blockId = activeComposer.snapshot().composer?.draft?.blockId;
      if (blockId) activateBlock(blockId);
      setTarget(null);
    });
    if (opened)
      document
        .querySelector<HTMLElement>('#comment-popover [role="textbox"]')
        ?.focus({ preventScroll: true });
  }
  function beginReadingComment(passage: CapturedMobilePassage | null) {
    if (!session?.canComment) return;
    pressedPassage.current = null;
    setSidePanel(null);
    if (composerRef.current?.snapshot().state.name === "dismissed") openReadingDraft(null);
    else if (passage) openReadingDraft(passage);
    else {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      setPickingParagraph(true);
    }
  }
  function startComment(
    id: string,
    selected: import("./comment-draft.ts").CommentDraftSelection & { label?: string },
    reading = false,
  ) {
    if (!hasDocument(session) || !id || !selected) return;
    if (!session.canComment) {
      activateBlock(id);
      setCommentsOpen(true);
      return;
    }
    const activeComposer = composerRef.current;
    if (!activeComposer) return;
    try {
      const draft = editor.module!.captureCommentDraft(session.doc, id, selected);
      const quote = selected.label ?? selected.text.replaceAll("\ufffc", "\n");
      if (reading) return openReadingDraft({ draft, quote });
      setPickingParagraph(false);
      readingComment.current = false;
      if (draft && activeComposer.start(draft, quote)) {
        activateBlock(draft.blockId);
        setTarget(null);
      }
    } catch (error) {
      showError(error);
    }
  }
  // A new thread's passage shows briefly, then returns to its resting style.
  useEffect(() => {
    if (target?.source !== "created") return;
    const subscription = timer(CREATED_FLASH_MS).subscribe(() =>
      setTarget((current) => (current === target ? null : current)),
    );
    return () => subscription.unsubscribe();
  }, [target]);
  function closeComments() {
    const trigger = commentsButton.current;
    const closingFocus = document.activeElement;
    const closingSession = host.current;
    setCommentsOpen(false);
    if (
      closingFocus !== trigger &&
      closingFocus !== document.body &&
      !document.getElementById("page-comments")?.contains(closingFocus)
    )
      return;
    requestAnimationFrame(() => {
      // Native dialog close can already return focus. A later frame must not
      // overwrite a new editor/control selection or a different Page's focus.
      const active = document.activeElement;
      if (
        trigger?.isConnected &&
        commentsButton.current === trigger &&
        host.current === closingSession &&
        trigger.getAttribute("aria-expanded") === "false" &&
        (active === closingFocus || active === document.body || active === trigger)
      )
        trigger.focus({ preventScroll: true });
    });
  }
  function toggleComments() {
    if (commentsOpen) closeComments();
    else setCommentsOpen(true);
  }
  function openSources(id: string | null, trigger: HTMLElement | null) {
    setPickingParagraph(false);
    sourceOpener.current = trigger;
    setSourceSelection({ id });
    setSidePanel("sources");
  }
  function pageActionsTrigger() {
    return (
      documentDisclosure.current?.querySelector<HTMLElement>("summary") ??
      document.querySelector<HTMLElement>(".page-menu-button")
    );
  }
  function closeSources() {
    const trigger = sourceOpener.current;
    const closingSession = host.current;
    setSidePanel((current) => (current === "sources" ? null : current));
    requestAnimationFrame(() => {
      if (host.current !== closingSession || document.getElementById("page-sources")) return;
      if (document.activeElement !== document.body && document.activeElement !== trigger) return;
      (trigger?.isConnected ? trigger : pageActionsTrigger())?.focus({ preventScroll: true });
    });
  }
  function revealSourceUse(
    use: import("./SourcesPanel.tsx").SourceUse | import("./SourcesPanel.tsx").LibraryPinEntry,
    { close = false } = {},
  ) {
    if (close) setSidePanel((current) => (current === "sources" ? null : current));
    const current = session;
    requestAnimationFrame(() => {
      if (host.current !== current) return;
      const block = article.current?.querySelector<HTMLElement>(
        `[data-block-id="${CSS.escape(use.blockId)}"]`,
      );
      const selector = use.kind === "view" ? ".wordgard-view-embed" : ".wordgard-dataframe-table";
      const element = block?.querySelectorAll<HTMLElement>(selector)[use.ordinal] ?? block;
      if (!element) return;
      article.current
        ?.querySelectorAll(".source-revealed")
        .forEach((item) => item.classList.remove("source-revealed"));
      element.classList.add("source-revealed");
      if (!element.hasAttribute("tabindex")) element.tabIndex = -1;
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "center", behavior: "instant" });
    });
  }
  useEffect(() => {
    if (!sourcesOpen)
      article.current
        ?.querySelectorAll(".source-revealed")
        .forEach((item) => item.classList.remove("source-revealed"));
  }, [sourcesOpen, session]);
  useEffect(() => {
    const element = article.current;
    if (!element || !commentsOpen) return;
    const over = (event: PointerEvent) =>
      setHoveredThread(
        event.target instanceof Element
          ? (event.target.closest<HTMLElement>(".comment-passage")?.dataset.commentThread ?? null)
          : null,
      );
    const leave = () => setHoveredThread(null);
    element.addEventListener("pointerover", over);
    element.addEventListener("pointerleave", leave);
    return () => {
      element.removeEventListener("pointerover", over);
      element.removeEventListener("pointerleave", leave);
      setHoveredThread(null);
    };
  }, [commentsOpen, session?.pageId]);
  function selectThreadTarget(id: string | null, source: string) {
    const thread = id && threads.find((thread) => thread.id === id);
    setTarget(thread ? { id, state: thread.state, request: performance.now(), source } : null);
  }
  function selectComment(id: string | null) {
    selectThreadTarget(id, "passage");
    setCommentsOpen(true);
  }
  function revealComment(thread: CommentThread) {
    setTarget({ id: thread.id, state: thread.state, request: performance.now(), source: "quote" });
    revealBlock(thread);
  }
  /** Scroll to the block of a block thread or a detached one. An attached
   * passage is scrolled to by its block's editor. */
  function revealBlock(thread: CommentThread) {
    const id =
      thread.target?.kind === "selection" ? thread.target.anchor?.blockId : thread.target?.blockId;
    if (id && (thread.target?.kind === "block" || thread.selectionContext?.status === "detached"))
      article.current
        ?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView({ block: "center" });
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
  useEffect(() => {
    // /pages is headed "Pages", the product name, so its tab is the product
    // name alone rather than "Pages · Pages".
    document.title = brandTabTitle(
      page
        ? page.title || "Untitled"
        : index?.kind === "projects" && !projectOpen && !trashOpen && !opening
          ? "Projects"
          : index?.kind === "inbox" && !projectOpen && !trashOpen && !opening
            ? "Inbox"
            : undefined,
    );
  }, [page?.title, index, projectOpen, trashOpen, opening]);
  // The open Page's title as this tab has it, over a listing's older copy.
  const ownTitle = <T extends { page_id: string }>(item: T) =>
    page && item.page_id === page.page_id ? { ...item, title: page.title } : item;
  const listedPages = mergePageListings(pickerFailed ? null : pickerSnapshot.items, localPages).map(
    ownTitle,
  );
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
  // The account's name as its menu shows it, or null when it has none to
  // show and the menu reads "Your account".
  const shownAccountName =
    menuAccount?.displayName &&
    menuAccount.displayName !== menuAccount.principal &&
    !/@|%40/i.test(menuAccount.displayName)
      ? menuAccount.displayName
      : null;
  const accountName = shownAccountName ?? "Your account";
  const organizationNames = menuAccount?.organizations?.join(", ");
  const usage = quotaNotice(quota);
  const openComments = threads.filter((thread) => thread.state === "open").length;
  // The page menu: Document actions on desktop, the ⋯ menu on phones.
  const pageActions = session
    ? [
        session.canWrite && {
          key: "formatting",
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
        {
          key: "sources",
          label: "Sources",
          icon: Database,
          run: () => {
            const trigger = pageActionsTrigger();
            if (documentDisclosure.current) documentDisclosure.current.open = false;
            openSources(null, trigger);
          },
        },
        { key: "copy-link", label: "Copy link", icon: Link, run: () => copyLink() },
        {
          key: "save-recovery",
          label: "Save recovery copy",
          run: saveRecoveryCopy,
        },
        projectDetails.name === "failed" && {
          key: "retry-project-access",
          label: "Retry Project access",
          run: () => loadProjectDetails(session, projectDetails.projectId),
        },
        recoveryDownloadAction(localRecoveries, downloadDraft),
        session.canRestore && {
          key: "restore",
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
            label: "Move to…",
            icon: FolderInput,
            run: startMove,
          },
        addsToProject &&
          placement.kind !== "project" && {
            key: "new-sub-page",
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
      ].filter((action) => !!action)
    : [];
  const brand = readDeploymentBrand();
  const recoveryState = session?.recoveryCapture?.state;
  const buildUpdate = useBuildUpdate({
    session,
    editorUnavailable: editorUnavailable && !!account,
  });
  const body = (
    <div className={page ? "app has-document" : "app"} onKeyDownCapture={formattingShortcut}>
      <header className={dashboardScreen ? "app-header dashboard-header" : "app-header"}>
        <div className="header-navigation">
          <a href="/" className="brand" onClick={account ? home : undefined}>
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
          {account && page && (
            <button
              className="subtle-button pages-trigger document-switcher"
              aria-label={`${page.title || "Untitled"}, switch page`}
              title="Switch page"
              onClick={() => {
                setPickerError("");
                picker.open(authentication.current?.identity?.principal ?? null);
              }}
              aria-haspopup="dialog"
              aria-expanded={pickerOpen}
            >
              <ChevronDown size={14} aria-hidden="true" />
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
                aria-label="Search Pages"
                aria-keyshortcuts="/"
                placeholder="Search Pages & Projects"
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
            </div>
          )}
          {menuAccount && (
            <details className="account-actions" ref={accountDisclosure}>
              <summary className="icon-button" aria-label="Account" title="Account">
                <ProfilePicture
                  imageUrl={menuAccount.picture}
                  className="account-avatar"
                  fallback={<UserRound size={19} aria-hidden="true" />}
                />
              </summary>
              <div className="menu-popover">
                <p
                  className="account-name"
                  title={organizationNames ? undefined : menuAccount.email}
                >
                  {accountName}
                  {organizationNames && (
                    <span className="account-organizations" title={organizationNames}>
                      {organizationNames}
                    </span>
                  )}
                </p>
                <AppearanceControls />
                <a
                  href="/connect"
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    if (accountDisclosure.current) accountDisclosure.current.open = false;
                  }}
                >
                  <Plug size={16} aria-hidden="true" /> Connect an agent
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
                {authentication.current?.accountControls === true && !agentsMissing && (
                  <button
                    onClick={() => {
                      if (accountDisclosure.current) accountDisclosure.current.open = false;
                      setAgentsOpen(true);
                    }}
                  >
                    <Unplug size={16} aria-hidden="true" /> Connected agents
                  </button>
                )}
                <button onClick={signout}>
                  <LogOut size={16} aria-hidden="true" /> Sign out
                </button>
              </div>
            </details>
          )}
          {account && agentsOpen && (
            <LazyDialogBoundary label="Connected agents" onClose={() => setAgentsOpen(false)}>
              <LazyConnectedAgents
                returnFocus={() => accountDisclosure.current?.querySelector<HTMLElement>("summary")}
                onClose={() => setAgentsOpen(false)}
                onSignedOut={() => void leaveSignedOut().catch(showError)}
                onUnavailable={() => setAgentsMissing(true)}
              />
            </LazyDialogBoundary>
          )}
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
        <main className="welcome">
          <h1>
            {["page", "project"].includes(readPageRoute(location.href).kind)
              ? `Sign in to open this ${readPageRoute(location.href).kind === "project" ? "Project" : "Page"}.`
              : "A place to write together."}
          </h1>
          <p>Shared documents that people and agents edit together. Agents connect over MCP.</p>
          {/* Tools that run the script read this view, not the shell's
              <noscript>, so the agent pointers are prose here too. */}
          <p className="welcome-agents">
            Connecting an agent? Read the <a href="/llms.txt">agent guide</a> or{" "}
            <a href="/connect">set up a connection</a>.
          </p>
          <div className="welcome-actions">
            <Button asChild>
              <a
                href={`/api/auth/login?return_to=${encodeURIComponent(location.pathname + location.search + location.hash.replaceAll("\\", "%5C"))}`}
              >
                Sign in
              </a>
            </Button>
            <Button asChild variant="outline">
              <a href="/connect">Connect an agent</a>
            </Button>
          </div>
        </main>
      ) : (
        <>
          {(pickerMounted || pickerOpen) && (
            <LazyDialogBoundary label="the page switcher" onClose={() => picker.close()}>
              <LazyPagePicker
                open={pickerOpen}
                pages={listedPages}
                loading={pickerLoading}
                currentId={page?.page_id}
                onClose={() => picker.close()}
                onOpen={open}
                onCreate={create}
                createProject={
                  addsToProject && placement?.project_id
                    ? { project_id: placement.project_id, title: placementProject?.title }
                    : null
                }
                onCreateInProject={(projectId) => createIn({ project_id: projectId })}
                onTrash={showTrash}
                onOpenIndex={navigateIndex}
                projects={projects}
                currentProjectId={projectOpen}
                onOpenProject={(id) => openProject(id)}
                onCreateProject={() => setContainerDialog({ kind: "create" })}
                creating={creating || !!session?.authRequired}
                error={pickerError}
              />
            </LazyDialogBoundary>
          )}
          {containerDialog?.kind === "create" && (
            <LazyDialogBoundary
              label="the New Project dialog"
              onClose={() => setContainerDialog(null)}
            >
              <LazyProjectCreator
                tool={tool}
                onClose={() => setContainerDialog(null)}
                onCreated={(receipt) => {
                  if (
                    receipt &&
                    typeof receipt === "object" &&
                    "project_id" in receipt &&
                    typeof receipt.project_id === "string"
                  )
                    projectCreated(receipt.project_id, receipt);
                }}
              />
            </LazyDialogBoundary>
          )}
          {containerDialog?.kind === "move" && (
            <LazyDialogBoundary label="the Move dialog" onClose={() => setContainerDialog(null)}>
              <LazyMoveDialog
                key={containerDialog.pageId}
                tool={tool}
                pageId={containerDialog.pageId}
                title={containerDialog.title}
                origin={containerDialog.origin}
                currentProject={containerDialog.currentProject}
                returnFocus={pageMenuButton}
                projects={projects}
                onClose={() => setContainerDialog(null)}
                onMoved={moved}
              />
            </LazyDialogBoundary>
          )}
          {containerDialog?.kind === "delete-project" && (
            <LazyDialogBoundary
              label="the Delete Project dialog"
              onClose={() => setContainerDialog(null)}
            >
              <LazyDeleteProjectDialog
                key={containerDialog.projectId}
                tool={tool}
                projectId={containerDialog.projectId}
                title={containerDialog.title}
                returnFocus={pageMenuButton}
                onClose={() => setContainerDialog(null)}
                onDeleted={(id) => projectDeleted(id, containerDialog.documentId)}
              />
            </LazyDialogBoundary>
          )}
          {hasDocument(session) && page && editorModule ? (
            <>
              {editorModule.PageFollowController && (
                <editorModule.PageFollowController
                  article={article}
                  session={session}
                  followState={followState}
                  onDispatchFollow={dispatchFollow}
                />
              )}
              {editorModule.PageOutline && (
                <editorModule.PageOutline
                  article={article}
                  session={session}
                  followingKey={followState.name === "following" ? followState.targetKey : null}
                  onToggleFollow={toggleFollow}
                  onNavigateHeading={(anchor) => {
                    dispatchFollow({ type: "userScrolled" });
                    headingScroll.request(projectOpen ?? session.pageId, anchor);
                  }}
                  onUserNavigate={() => dispatchFollow({ type: "userScrolled" })}
                />
              )}
              <main
                className={sidePanel ? "workspace document with-comments" : "workspace document"}
              >
                <article ref={article}>
                  <h1 className="document-print-title sr-only">{page.title || "Untitled"}</h1>
                  {editorModule.HeadingAnchors && (
                    <editorModule.HeadingAnchors
                      article={article}
                      session={session}
                      projectId={projectOpen}
                      scroll={headingScroll}
                      onOpenRoute={openRoute}
                      onError={setError}
                    />
                  )}
                  {placement?.kind === "project" && placement.project_id ? (
                    <ProjectChip />
                  ) : (
                    <Breadcrumbs
                      crumbs={placement?.breadcrumbs ?? []}
                      onOpenProject={(id) => openProject(id)}
                      onOpenPage={open}
                    />
                  )}
                  <input
                    ref={titleInput}
                    className="document-title"
                    aria-label="Page title"
                    title={page.title || "Untitled"}
                    placeholder="Untitled"
                    // Prose, not a form field: see prose-entry.mjs.
                    autoComplete="off"
                    autoCorrect="on"
                    autoCapitalize="sentences"
                    maxLength={editor.module?.TITLE_MAX_LENGTH}
                    value={titleComposing ?? page.title}
                    readOnly={!session.canWrite}
                    onSelect={(event) => rememberTitleSelection(event.currentTarget)}
                    onCompositionStart={(event) =>
                      titleEvent(
                        {
                          type: "compositionstart",
                          base: titleBase(),
                          value: event.currentTarget.value,
                        },
                        event.currentTarget,
                      )
                    }
                    onCompositionEnd={(event) =>
                      titleEvent({ type: "compositionend" }, event.currentTarget)
                    }
                    onBlur={(event) =>
                      titleEvent(
                        { type: "blur", value: event.currentTarget.value },
                        event.currentTarget,
                      )
                    }
                    onChange={(event) =>
                      titleEvent(
                        {
                          type: "input",
                          composing: !!(event.nativeEvent as InputEvent).isComposing,
                          base: titleBase(),
                          value: event.currentTarget.value,
                        },
                        event.currentTarget,
                      )
                    }
                    onKeyDown={(event) => {
                      if (!titleHandsOffToBody(event, session.canWrite)) return;
                      event.preventDefault();
                      const first = editorModule.orderedBlockIds(session.doc)[0];
                      // Mount and focus the body before the next key: a new Page
                      // has no block yet, and keys typed while one renders would
                      // land in the title.
                      flushSync(() => {
                        if (first) {
                          activateBlock(first);
                          setFocusBlock(first);
                        } else continueWriting();
                      });
                      const id = first ?? editorModule.orderedBlockIds(session.doc)[0];
                      if (id)
                        article.current
                          ?.querySelector<HTMLElement>(
                            `[data-block-id="${CSS.escape(id)}"] wg-content`,
                          )
                          ?.focus();
                    }}
                  />
                  {editorModule.SourcesLine && (
                    <editorModule.SourcesLine
                      key={session.pageId}
                      session={session}
                      onOpen={openSources}
                      open={sourcesOpen}
                    />
                  )}
                  {editorModule.ProjectPages &&
                    placement?.project_id &&
                    placement.kind === "project" && (
                      <editorModule.ProjectPages
                        key={placement.project_id}
                        title={placementProject?.title}
                        pages={projectPagesShown ? projectPagesList : null}
                        onOpen={open}
                        onCreate={
                          addsToProject
                            ? () => createIn({ project_id: placement.project_id! })
                            : undefined
                        }
                        creating={creating}
                      />
                    )}
                  {editorModule.SubPages &&
                    placement?.kind === "page" &&
                    session &&
                    !session.authRequired &&
                    !session.accessProblem &&
                    !session.accessDenied &&
                    !session.accessReloadRequired &&
                    !session.trash &&
                    session.identity?.principal &&
                    session.identity?.principal === account?.principal && (
                      <editorModule.SubPages
                        key={JSON.stringify([session.pageId, session.identity?.principal])}
                        pageId={session.pageId}
                        principal={session.identity?.principal}
                        call={tool}
                        onOtherAccount={() => accountHooks.otherAccount()}
                        onOpen={open}
                        onCreateSubPage={
                          addsToProject ? () => createIn({ parent_id: session.pageId }) : undefined
                        }
                        creating={creating}
                      />
                    )}
                  <PageBlocks
                    blocks={page.blocks}
                    renderBlock={(block) => (
                      <editorModule.WordgardEditor
                        replica={session}
                        id={block.id}
                        editable={session.canWrite}
                        commentable={session.canComment}
                        onError={setError}
                        pickingParagraph={phoneHeader && session.canComment && pickingParagraph}
                        onComment={(selected, reading) => startComment(block.id, selected, reading)}
                        onRevealComment={selectComment}
                        toolbarHost={active === block.id ? toolbar : null}
                        toolbarOpen={toolbarOpen}
                        onActivate={() => activateBlock(block.id)}
                        threads={threads}
                        commentTarget={target}
                        commentDraft={
                          composerState.composer?.draft.blockId === block.id &&
                          (composerState.state.name === "open" ||
                            composerState.state.name === "sending")
                            ? composerState.composer.draft
                            : null
                        }
                      />
                    )}
                  />
                  {session.doc && editorModule.PageFootnotes && (
                    <editorModule.PageFootnotes
                      key={session.pageId}
                      doc={session.doc}
                      editable={session.canWrite}
                      article={article}
                    />
                  )}
                  {/* Blank space below the last block: a click there puts the
                    caret in an empty paragraph at the end of the last block,
                    inside it (writing-continuation.ts). Its label shows
                    only under keyboard focus, when the editor has no caret,
                    so it can't be mistaken for the caret's line. It stays in
                    the tab order for a last block that ArrowDown and
                    Mod-Enter can't leave: read-only or not rich text. */}
                  {session.canWrite && (
                    <button
                      type="button"
                      className="writing-continuation"
                      onClick={continueWriting}
                    >
                      <span className="writing-continuation-label">Continue writing</span>
                    </button>
                  )}
                </article>
                {editorModule.MarginThreads && marginRequested() && !sidePanel && (
                  <editorModule.MarginThreads
                    key={`margin-${session.pageId}`}
                    article={article}
                    threads={threads}
                    activeId={target?.id ?? null}
                    onOpen={selectComment}
                  />
                )}
                {sourcesOpen && (
                  <editorModule.SourcesPanel
                    key={`sources-${session.pageId}`}
                    session={session}
                    selection={sourceSelection}
                    onClose={closeSources}
                    onReveal={revealSourceUse}
                  />
                )}
                {phoneHeader &&
                  session.canComment &&
                  !sidePanel &&
                  !["open", "sending"].includes(composerState.state.name) && (
                    <>
                      {["idle", "dismissed"].includes(composerState.state.name) &&
                        !pickingParagraph && (
                          <editorModule.SelectionCommentButton
                            article={article}
                            onComment={openReadingDraft}
                          />
                        )}
                      <div className="reading-comment-action">
                        {pickingParagraph ? (
                          <>
                            <span role="status">Tap a paragraph</span>
                            <button
                              className="subtle-button"
                              onClick={() => setPickingParagraph(false)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            className="subtle-button"
                            ref={readingCommentButton}
                            onPointerDown={(event) => {
                              pressedPassage.current = editorModule.selectedMobilePassage(
                                article.current,
                              );
                              event.preventDefault();
                            }}
                            onPointerCancel={() => {
                              pressedPassage.current = null;
                            }}
                            onClick={(event) =>
                              beginReadingComment(
                                (event.detail && pressedPassage.current) ||
                                  editorModule.selectedMobilePassage(article.current),
                              )
                            }
                          >
                            <MessageSquarePlus size={18} aria-hidden="true" />
                            {composerState.state.name === "dismissed" ? "Resume draft" : "Comment"}
                          </button>
                        )}
                      </div>
                    </>
                  )}
                <editorModule.CommentsPanel
                  key={session.pageId}
                  open={commentsOpen}
                  session={session}
                  threads={threads}
                  composer={composer}
                  target={target}
                  principal={account?.principal ?? null}
                  hovered={hoveredThread}
                  onClose={closeComments}
                  onComposeFromReading={
                    phoneHeader && session.canComment ? () => beginReadingComment(null) : null
                  }
                  onReveal={revealComment}
                  onSelect={(id) => {
                    // Panel selections highlight the passage without drilling in.
                    selectThreadTarget(id, "panel");
                  }}
                  onRead={
                    session.credentialCanWrite
                      ? (mark) =>
                          inboxMarks.mark({
                            page_id: session.pageId,
                            principal: session.identity?.principal ?? null,
                            ...mark,
                          })
                      : undefined
                  }
                  next={
                    inbox.principal &&
                    (inbox.name !== "counted" || inbox.waiting !== 0) &&
                    inbox.name !== "unavailable"
                      ? (thread) => (
                          <Suspense fallback={null}>
                            <NextWaiting
                              call={tool}
                              onOtherAccount={() => accountHooks.otherAccount()}
                              open={open}
                              count={inboxCount}
                              pageId={session.pageId}
                              threadId={thread.id}
                            />
                          </Suspense>
                        )
                      : null
                  }
                />
                {composer && editorModule?.CommentPopover && (
                  <editorModule.CommentPopover
                    key={`popover-${session.pageId}`}
                    composer={composer}
                    session={session}
                    containerRef={article}
                  />
                )}
              </main>
            </>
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
                pageId={routedDocument()}
                projectId={currentProjectId}
              />
            ) : (
              <main className="welcome">
                <p role="status">Opening…</p>
              </main>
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
              <a
                href={PROJECTS_PATH}
                onClick={(event) => {
                  if (!isPlainNavigation(event)) return;
                  event.preventDefault();
                  navigateIndex("projects");
                }}
              >
                Back to Projects
              </a>
            </main>
          ) : index?.kind === "projects" ? (
            <Suspense fallback={<main className="page-library index-view" aria-busy="true" />}>
              <ProjectsIndex
                key={index.visit}
                tool={tool}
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
          ) : trashOpen ? (
            <Suspense
              fallback={
                <main className="welcome">
                  <p role="status">Loading Trash…</p>
                </main>
              }
            >
              <LazyTrashView
                tool={tool}
                principal={account.principal}
                identity={authentication.current?.identity}
                projects={projects}
                creating={creating}
                onBack={() => home(null)}
                onSelectTab={(access) =>
                  home(null, { refreshCatalog: false, library: { ...LIBRARY_DEFAULTS, access } })
                }
                onSelectProject={(projectId) =>
                  home(null, {
                    refreshCatalog: false,
                    library: { ...LIBRARY_DEFAULTS, projectId },
                  })
                }
                onOpenProject={(id) => openProject(id)}
                onCreate={create}
                onCreateProject={() => setContainerDialog({ kind: "create" })}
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
              projects={projects}
              drafts={localPages}
              notice={usage ?? undefined}
              creating={creating}
              onViewChange={index ? followLibrary(index.visit, index.principal) : followAddress}
              onOpen={(id, link) => {
                // A match in the text opens its Page at the match's heading.
                const anchor = link?.anchor ?? null;
                if (anchor) headingScroll.request(id, anchor);
                void open(id, { slug: link?.slug ?? null, anchor });
              }}
              onOpenProject={(id) => openProject(id)}
              onCreate={create}
              onStarter={
                authentication.current?.canWrite && projectsReady && !projects.length
                  ? (starter) => createIn({ starter })
                  : undefined
              }
              onCreateInProject={(projectId) => void createIn({ project_id: projectId })}
              onCreateProject={() => setContainerDialog({ kind: "create" })}
              onTrash={showTrash}
              inboxCount={inboxCount}
              searchBridge={librarySearchBridge}
              onQuerySync={setDashboardQuery}
              onWarm={warmEditor}
              onError={index ? reportListing(index.visit, index.principal) : reportAddressListing}
              onRetry={retryListing}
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
          <CommentAuthorPictures.Provider value={authorPictures}>
            {body}
          </CommentAuthorPictures.Provider>
        </ViewerProfile.Provider>
      </CurrentProject.Provider>
    </CurrentPage.Provider>
  );
}

function useDismissibleDisclosure() {
  const disclosure = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    const dismissOutside = (event: Event) => {
      const element = disclosure.current;
      if (element?.open && event.target instanceof Node && !element.contains(event.target))
        element.open = false;
    };
    const dismissEscape = (event: KeyboardEvent) => {
      const element = disclosure.current;
      if (event.key !== "Escape" || !element?.open) return;
      event.preventDefault();
      element.open = false;
      element.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside, true);
    document.addEventListener("keydown", dismissEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside, true);
      document.removeEventListener("keydown", dismissEscape);
    };
  }, []);
  return disclosure;
}

// A render page never mounts the app (bootRenderPage, above).
if (!render)
  createRoot(document.getElementById("root")!).render(
    <ScreenBoundary>
      <App />
    </ScreenBoundary>,
  );
