import React, { Suspense, lazy } from "react";
import { MessageSquarePlus } from "lucide-react";
import { PageBlocks } from "./BlockBoundary.tsx";
import { Breadcrumbs, ProjectChip } from "./ProjectView.tsx";
import { marginRequested } from "./feature-flags.ts";
import { railHoldsProjectPages, railShown, type RailContext } from "./rail-machine.ts";
import { usePageRail, useRailTreeWanted } from "./use-page-rail.ts";

import type { InboxCount } from "./comment-inbox-count.ts";
import type { InboxMarks } from "./comment-inbox-marks.ts";
import type { CommentThread } from "./CommentsPanel.tsx";
import type { FollowModeEvent, FollowModeState } from "./follow-mode-machine.ts";
import type { HeadingScroll } from "./heading-scroll.ts";
import type { PresenceParticipant } from "./PageActivity.tsx";
import type { PagePlacement } from "./page-create-machine.ts";
import type * as PageEditor from "./page-editor.ts";
import type { PageLinkRoute } from "./PageLinkCard.tsx";
import type { PageRailProps } from "./PageRail.tsx";
import type { pageLocation } from "./projects.ts";
import type { ProjectPageRow } from "./ProjectView.tsx";
import type { tool } from "./request.ts";
import type { PageSession } from "./session.ts";
import type { useDocumentPanels } from "./use-document-panels.ts";

type PageEditorModule = typeof PageEditor;
type Placement = Awaited<ReturnType<typeof pageLocation>>;
type DocumentPanels = ReturnType<typeof useDocumentPanels>;

// The Comments panel's Next waiting thread control, loaded when the panel
// shows a thread while threads wait or the count is unknown. Its chunk failing
// to load draws no control: the Page beside it stays up, where a rejected
// import would reach ScreenBoundary and replace it.
const NextWaiting = lazy(() => import("./NextWaiting.tsx").catch(() => ({ default: () => null })));

export type PageWorkspaceProps = {
  editor: PageEditorModule;
  session: PageSession & { readonly doc: NonNullable<PageSession["doc"]> };
  page: NonNullable<ReturnType<PageSession["snapshot"]>>;
  threads: CommentThread[];
  accountPrincipal: string | null;
  article: React.RefObject<HTMLElement | null>;
  titleInput: React.RefObject<HTMLInputElement | null>;
  titleFocusRequest: PageSession | null;
  currentSession: () => PageSession | null;
  onClearTitleFocus: (request: PageSession) => void;
  followState: FollowModeState;
  onDispatchFollow: (event: FollowModeEvent) => void;
  onToggleFollow: (participant: PresenceParticipant) => void;
  projectOpen: string | null;
  headingScroll: HeadingScroll;
  onOpenRoute: (route: PageLinkRoute & { slug?: string | null }, anchor?: string | null) => void;
  onError: (message: string) => void;
  onShowError: (error: unknown) => void;
  placement: Placement | null;
  placementProject: { title?: string } | null | undefined;
  projectPagesShown: boolean;
  projectPagesList: ProjectPageRow[];
  addsToProject: boolean;
  /** The rail beside a Project or a Page in one (PageRail.tsx): the
   * Project's Pages, the account's Projects, and the ways out of the Page. */
  railTree: PageRailProps["tree"];
  projects: PageRailProps["projects"];
  /** The rail lists a Page's Project: the shell keeps its Pages listed. */
  onRailTree: (wanted: boolean) => void;
  onHome: () => void;
  onTrash: () => void;
  onNewProject: () => void;
  creating: boolean;
  onOpenProject: (id: string) => void;
  onOpenPage: (id: string, options?: { slug?: string | null; thread?: string | null }) => unknown;
  onCreateIn: (placement: PagePlacement) => void;
  tool: typeof tool;
  onOtherAccount: () => void;
  activeBlockId: string | null;
  toolbar: HTMLDivElement | null;
  toolbarOpen: boolean;
  phoneHeader: boolean;
  onActivateBlock: (id: string | null) => void;
  onFocusBlock: (id: string | null) => void;
  onContinueWriting: () => void;
  onGoTo: () => void;
  panels: DocumentPanels;
  inbox: ReturnType<InboxCount["store"]["snapshot"]>;
  inboxCount: InboxCount;
  inboxMarks: InboxMarks;
};

export function PageWorkspace({
  editor,
  session,
  page,
  threads,
  accountPrincipal,
  article,
  titleInput,
  titleFocusRequest,
  currentSession,
  onClearTitleFocus,
  followState,
  onDispatchFollow,
  onToggleFollow,
  projectOpen,
  headingScroll,
  onOpenRoute,
  onError,
  onShowError,
  placement,
  placementProject,
  projectPagesShown,
  projectPagesList,
  addsToProject,
  railTree,
  projects,
  onRailTree,
  onHome,
  onTrash,
  onNewProject,
  creating,
  onOpenProject,
  onOpenPage,
  onCreateIn,
  tool: callTool,
  onOtherAccount,
  activeBlockId,
  toolbar,
  toolbarOpen,
  phoneHeader,
  onActivateBlock,
  onFocusBlock,
  onContinueWriting,
  onGoTo,
  panels,
  inbox,
  inboxCount,
  inboxMarks,
}: PageWorkspaceProps) {
  const {
    sidePanel,
    commentsOpen,
    sourcesOpen,
    pickingParagraph,
    setPickingParagraph,
    sourceSelection,
    target,
    hoveredThread,
    readingCommentButton,
    pressedPassage,
    composer,
    composerState,
    openReadingDraft,
    beginReadingComment,
    startComment,
    closeComments,
    openSources,
    closeSources,
    revealSourceUse,
    selectThreadTarget,
    selectComment,
    revealComment,
  } = panels;

  // The rail belongs to a document in a Project. A Page in none keeps the
  // floating outline.
  const railContext: RailContext = !placement?.project_id
    ? "none"
    : placement.kind === "project"
      ? "project"
      : "page";
  const rail = usePageRail({
    context: railContext,
    documentKey: session.pageId,
    docked: !!sidePanel,
    onClosePanel: () => (commentsOpen ? closeComments() : closeSources()),
  });
  const railOn = railShown(rail.state);
  useRailTreeWanted(railOn && railContext === "page" && rail.state.level !== "outline", onRailTree);
  // The Project's Pages line leaves the screen when the rail takes its
  // place. Focus it held goes to the rail's first control; read before the
  // commit removes the line.
  const holdsPages = railHoldsProjectPages(rail.state);
  const pagesLineLeaving = React.useRef(false);
  pagesLineLeaving.current =
    holdsPages &&
    !!article.current?.querySelector(".project-pages")?.contains(document.activeElement);
  React.useLayoutEffect(() => {
    if (pagesLineLeaving.current)
      document
        .querySelector<HTMLElement>(".page-rail [data-rail-first], .page-rail-toggle")
        ?.focus({ preventScroll: true });
    pagesLineLeaving.current = false;
  }, [holdsPages]);
  // One outline: the rail's outline level where the rail shows, else floating.
  const outline = editor.PageOutline && (!railOn || rail.state.level === "outline") && (
    <editor.PageOutline
      article={article}
      session={session}
      followingKey={followState.name === "following" ? followState.targetKey : null}
      onToggleFollow={onToggleFollow}
      onUserNavigate={() => onDispatchFollow({ type: "userScrolled" })}
      variant={railOn ? "rail" : "floating"}
    />
  );
  // The rail's back line names the Project, so the Page's own crumbs start
  // at its parent Pages.
  const crumbs = (placement?.breadcrumbs ?? []).filter(
    (crumb) => !railOn || crumb.kind !== "project",
  );
  const sourcesLine = editor.SourcesLine && session && (
    <editor.SourcesLine
      key={`sources-line-${session.pageId}`}
      session={session}
      onOpen={openSources}
      open={sourcesOpen}
    />
  );
  return (
    <>
      {editor.PageFollowController && (
        <editor.PageFollowController
          article={article}
          session={session}
          followState={followState}
          onDispatchFollow={onDispatchFollow}
        />
      )}
      {!railOn && outline}
      {editor.PageRail && (
        <editor.PageRail
          state={rail.state}
          dispatch={rail.dispatch}
          project={
            placement?.project_id
              ? { project_id: placement.project_id, title: placementProject?.title }
              : null
          }
          pageId={railContext === "page" ? session.pageId : null}
          tree={railTree}
          projects={projects}
          outline={outline}
          onOpenPage={onOpenPage}
          onOpenProject={onOpenProject}
          onHome={onHome}
          onTrash={onTrash}
          onNewProject={onNewProject}
          onCreate={
            addsToProject && placement?.project_id
              ? () => onCreateIn({ project_id: placement.project_id! })
              : undefined
          }
          creating={creating}
        />
      )}
      <main className={sidePanel ? "workspace document with-comments" : "workspace document"}>
        <article ref={article}>
          <h1 className="document-print-title sr-only">{page.title || "Untitled"}</h1>
          {editor.HeadingAnchors && (
            <editor.HeadingAnchors
              article={article}
              session={session}
              projectId={projectOpen}
              scroll={headingScroll}
              onOpenRoute={onOpenRoute}
              onError={onError}
            />
          )}
          <div className="document-location">
            {placement?.kind === "project" && placement.project_id ? (
              <ProjectChip />
            ) : (
              <Breadcrumbs crumbs={crumbs} onOpenProject={onOpenProject} onOpenPage={onOpenPage} />
            )}
          </div>
          <editor.PageTitleInput
            inputRef={titleInput}
            articleRef={article}
            session={session}
            editor={editor}
            title={page.title}
            focusRequest={titleFocusRequest}
            currentSession={currentSession}
            onClearFocus={onClearTitleFocus}
            onActivate={onActivateBlock}
            onFocusBlock={onFocusBlock}
            onContinue={onContinueWriting}
            onError={onShowError}
          />
          {/* A Project's Pages line, wherever the rail does not hold the same
              list (rail-machine.ts). */}
          {editor.ProjectPages &&
            placement?.project_id &&
            placement.kind === "project" &&
            !holdsPages && (
              <editor.ProjectPages
                key={placement.project_id}
                title={placementProject?.title}
                pages={projectPagesShown ? projectPagesList : null}
                onOpen={onOpenPage}
                onCreate={
                  addsToProject
                    ? () => onCreateIn({ project_id: placement.project_id! })
                    : undefined
                }
                creating={creating}
              />
            )}
          {/* A Page's facts share one line under its title: its sources, then
              the Pages it holds. A Project's content keeps its own rows. */}
          {placement?.kind === "page" ? (
            <div className="page-facts">
              {sourcesLine}
              {editor.SubPages &&
                session &&
                !session.authRequired &&
                !session.accessProblem &&
                !session.accessDenied &&
                !session.accessReloadRequired &&
                !session.trash &&
                session.identity?.principal &&
                session.identity?.principal === accountPrincipal && (
                  <editor.SubPages
                    key={JSON.stringify([session.pageId, session.identity?.principal])}
                    pageId={session.pageId}
                    title={page.title}
                    principal={session.identity?.principal}
                    call={callTool}
                    onOtherAccount={onOtherAccount}
                    onOpen={onOpenPage}
                    onCreateSubPage={
                      addsToProject ? () => onCreateIn({ parent_id: session.pageId }) : undefined
                    }
                    creating={creating}
                  />
                )}
            </div>
          ) : (
            sourcesLine
          )}
          <PageBlocks
            blocks={page.blocks}
            renderBlock={(block) => (
              <editor.WordgardEditor
                replica={session}
                id={block.id}
                editable={session.canWrite}
                commentable={session.canComment}
                onError={onError}
                pickingParagraph={phoneHeader && session.canComment && pickingParagraph}
                onComment={(selected, reading) => startComment(block.id, selected, reading)}
                onRevealComment={selectComment}
                onGoTo={onGoTo}
                toolbarHost={activeBlockId === block.id ? toolbar : null}
                toolbarOpen={toolbarOpen}
                onActivate={() => onActivateBlock(block.id)}
                threads={threads}
                commentTarget={target}
                commentDraft={
                  composerState.composer?.draft.blockId === block.id &&
                  (composerState.state.name === "open" || composerState.state.name === "sending")
                    ? composerState.composer.draft
                    : null
                }
              />
            )}
          />
          {session.doc && editor.PageFootnotes && (
            <editor.PageFootnotes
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
            <button type="button" className="writing-continuation" onClick={onContinueWriting}>
              <span className="writing-continuation-label">Continue writing</span>
            </button>
          )}
        </article>
        {editor.MarginThreads && marginRequested() && !sidePanel && (
          <editor.MarginThreads
            key={`margin-${session.pageId}`}
            article={article}
            threads={threads}
            activeId={target?.id ?? null}
            onOpen={selectComment}
          />
        )}
        {sourcesOpen && (
          <editor.SourcesPanel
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
              {["idle", "dismissed"].includes(composerState.state.name) && !pickingParagraph && (
                <editor.SelectionCommentButton article={article} onComment={openReadingDraft} />
              )}
              <div className="reading-comment-action">
                {pickingParagraph ? (
                  <>
                    <span role="status">Tap a paragraph</span>
                    <button className="subtle-button" onClick={() => setPickingParagraph(false)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    className="subtle-button"
                    ref={readingCommentButton}
                    onPointerDown={(event) => {
                      pressedPassage.current = editor.selectedMobilePassage(article.current);
                      event.preventDefault();
                    }}
                    onPointerCancel={() => {
                      pressedPassage.current = null;
                    }}
                    onClick={(event) =>
                      beginReadingComment(
                        (event.detail && pressedPassage.current) ||
                          editor.selectedMobilePassage(article.current),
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
        <editor.CommentsPanel
          key={session.pageId}
          open={commentsOpen}
          session={session}
          threads={threads}
          composer={composer}
          target={target}
          principal={accountPrincipal}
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
                      call={callTool}
                      onOtherAccount={onOtherAccount}
                      open={onOpenPage}
                      count={inboxCount}
                      pageId={session.pageId}
                      threadId={thread.id}
                    />
                  </Suspense>
                )
              : null
          }
        />
        {composer && editor.CommentPopover && (
          <editor.CommentPopover
            key={`popover-${session.pageId}`}
            composer={composer}
            session={session}
            containerRef={article}
          />
        )}
      </main>
    </>
  );
}
