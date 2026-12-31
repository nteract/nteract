// Everything the viewer needs to open, show and edit a Page. Importing this
// module waits for the Automerge WASM runtime, so main.tsx
// loads it with import() (editor-loader.ts), at boot or on first use from an
// index route, and renders the shell without it. Keep every Automerge import behind this module;
// scripts/build.mjs fails the build if app.js can reach the runtime.
import * as A from "@automerge/automerge";

// Here rather than in a chunk of its own, which would split the code it shares
// with a Page into many (scripts/viewer-chunks.mjs HEADER_RULE_LIMIT).
export { LiveTablePage } from "./LiveTablePage.tsx";
export { prepareExecutableImage } from "./view-preloads.ts";
export { watchDashboard } from "./dashboard-preview.ts";
export { openPageWithRetry } from "./page-open.ts";
export { PageSession } from "./session.ts";
export { openPageReader } from "./page-reader.ts";
export { renderPage } from "./render-page.ts";
export { drawStarterPreview } from "./starter-preview.ts";
export { pageCard } from "../model/page-card.ts";
export { orderedBlockIds } from "../model/order.ts";
export { captureCommentDraft, sendCommentDraft } from "./comment-draft.ts";
export {
  isEmptyPage,
  placeContinuationCaret,
  writingContinuation,
} from "./writing-continuation.ts";
export { SelectionCommentButton } from "./SelectionCommentButton.tsx";
export { selectedMobilePassage } from "./mobile-passage.ts";
export { WordgardEditor } from "./WordgardEditor.tsx";
export { onRendererUnavailable } from "./wordgard-widgets.ts";
export { CommentsPanel } from "./CommentsPanel.tsx";
export { MarginThreads } from "./MarginThreads.tsx";
export { CommentComposer, draftRecord, hasDraftText } from "./comment-composer.ts";
export { SourcesPanel } from "./SourcesPanel.tsx";
import "./sub-pages.css";
import "./phone-sheet.css";
export { SourcesLine } from "./SourcesLine.tsx";
export { SubPages } from "./SubPages.tsx";
export { ProjectPages } from "./ProjectPages.tsx";
export { PageFootnotes } from "./PageFootnotes.tsx";
export { HeadingAnchors } from "./HeadingAnchors.tsx";
export { GoToPage } from "./GoToPage.tsx";
export { PageOutline } from "./PageOutline.tsx";
export { PageRail } from "./PageRail.tsx";
export { initialRail, railHomeLevel, railTransition } from "./rail-machine.ts";
export { projectTree } from "./projects.ts";
export {
  PageFollowController,
  resolveFollowOutlineItem,
  scrollToFollowTarget,
} from "./PageFollowController.tsx";
export { FOLLOW_MODE_IDLE, stepFollowMode } from "./follow-mode-machine.ts";
export { CommentPopover } from "./CommentPopover.tsx";
export { SaveStatus } from "./SaveStatus.tsx";
export { PageActionsList, PageControls, copyMarkdownAction } from "./PageControls.tsx";
export { PageNotices } from "./PageNotices.tsx";
export { PageLinkCard } from "./PageLinkCard.tsx";
export { PageTitleInput } from "./PageTitleInput.tsx";
export { PageWorkspace } from "./PageWorkspace.tsx";
export { captureCards } from "./card-capture.ts";
export {
  TITLE_IDLE,
  TITLE_MAX_LENGTH,
  composingTitle,
  resolveTitleSelection,
  titleChange,
  titleInput,
  titleSnapshot,
  writeTitle,
} from "./title-selection.ts";

/**
 * The heads a Trash move compares with the host's copy.
 */
export const pageHeads = (doc: A.Doc<unknown>): A.Heads => A.getHeads(doc);
export { holdKeyboard } from "./keyboard-handoff.ts";
export { trackVisualViewport } from "./visual-viewport.ts";
