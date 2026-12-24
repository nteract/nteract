import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { timer } from "rxjs";
import { readPageRoute, savedScroll } from "../shared/routes.ts";
import { focusReturnTarget } from "./focus-return.ts";
import { Store, useStore } from "./store.ts";

import type React from "react";
import type { CommentComposer } from "./comment-composer.ts";
import type { CommentDraftSelection } from "./comment-draft.ts";
import type { CommentThread } from "./CommentsPanel.tsx";
import type { CapturedMobilePassage } from "./mobile-passage.ts";
import type * as PageEditor from "./page-editor.ts";
import type { PageSession } from "./session.ts";
import type { SessionHost } from "./session-host.ts";
import type { LibraryPinEntry, SourceUse } from "./SourcesPanel.tsx";

type PageEditorModule = typeof PageEditor;
type Composer = CommentComposer;

export type CommentTarget = {
  reveal?: boolean;
  id: string;
  state: string;
  request: number;
  source: string;
};

export type LinkedThread = {
  pageId?: string;
  projectId?: string;
  id: string | null;
  reveal?: boolean;
};

export type SidePanel = "sources" | "comments" | null;

export function hasDocument(
  session: PageSession | null,
): session is PageSession & { readonly doc: NonNullable<PageSession["doc"]> } {
  return !!session?.doc;
}

const IDLE_COMPOSER_STORE = new Store(
  Object.freeze({ state: Object.freeze({ name: "idle" }), composer: null, body: "" }),
);

// How long a new thread's passage stays emphasized after the inline composer
// sends it.
const CREATED_FLASH_MS = 1600;

export type UseDocumentPanelsOptions = {
  session: PageSession | null;
  host: SessionHost<PageSession>;
  editor: { readonly module: PageEditorModule | null };
  threads: CommentThread[];
  projectOpen: string | null;
  article: React.RefObject<HTMLElement | null>;
  titleInput: React.RefObject<HTMLInputElement | null>;
  activeBlock: React.RefObject<string | null>;
  statusStack: React.RefObject<HTMLDivElement | null>;
  documentDisclosure: React.RefObject<HTMLDetailsElement | null>;
  activateBlock: (id: string | null) => void;
  onError: (error: unknown) => void;
};

export function useDocumentPanels({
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
  onError,
}: UseDocumentPanelsOptions) {
  const [sidePanel, setSidePanel] = useState<SidePanel>(null);
  const [pickingParagraph, setPickingParagraph] = useState(false);
  const [sourceSelection, setSourceSelection] = useState<{ id: string | null } | null>(null);
  const [target, setTarget] = useState<CommentTarget | null>(null);
  // The passage under the pointer, so the comments list can mark its row.
  const [hoveredThread, setHoveredThread] = useState<string | null>(null);
  const [linkedThread, setLinkedThread] = useState<LinkedThread>(() => {
    const route = readPageRoute(location.href);
    return {
      pageId: route.kind === "page" ? route.pageId : undefined,
      projectId: route.kind === "project" ? route.projectId : undefined,
      id: new URL(location.href).searchParams.get("thread"),
      reveal: savedScroll() === null,
    };
  });

  const commentsOpen = sidePanel === "comments";
  const sourcesOpen = sidePanel === "sources";
  const editorModule = editor.module;

  const sourceOpener = useRef<HTMLElement | null>(null);
  const commentsButton = useRef<HTMLButtonElement | null>(null);
  const readingCommentButton = useRef<HTMLButtonElement | null>(null);
  const pressedPassage = useRef<CapturedMobilePassage | null>(null);
  const readingComment = useRef(false);
  const composerRef = useRef<Composer | null>(null);

  useLayoutEffect(() => {
    const stack = statusStack.current;
    const app = stack?.parentElement;
    // Inline table controls and maximized tables also clear the toolbar and
    // notices when neither side panel is open.
    if (!session || !stack || !app) return;
    const measure = () => app.style.setProperty("--status-stack-height", `${stack.offsetHeight}px`);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(stack);
    return () => {
      observer?.disconnect();
      app.style.removeProperty("--status-stack-height");
    };
  }, [session, statusStack]);

  function setCommentsOpen(open: boolean) {
    if (open) setPickingParagraph(false);
    setSidePanel((current) => (open ? "comments" : current === "comments" ? null : current));
  }

  // The inline comment composer. Instantiated once the editor chunk loads and
  // outlives Pages; resetPanels resets it, and a send that settles after
  // the reset is ignored by its key.
  if (!composerRef.current && editorModule?.CommentComposer) {
    composerRef.current = new editorModule.CommentComposer({
      send: (current, body) => {
        const currentSession = host.current;
        if (!hasDocument(currentSession) || !current) throw Error("Page closed");
        return editorModule.sendCommentDraft(currentSession, current.draft, body);
      },
      // The composer mounts after this call. On a phone the keyboard stays
      // up across that frame (keyboard-handoff.ts, loaded with the editor).
      focusComposer: () => {
        const before = document.activeElement as HTMLElement | null;
        // `open`: iOS may have taken focus from the editor during the tap
        // that got here, and a composer opened from reading wants a keyboard.
        const release = editorModule.holdKeyboard(document, { open: true });
        requestAnimationFrame(() => {
          // No composer after all: focus goes back where it was, so removing
          // the stand-in doesn't close the keyboard.
          (
            document.querySelector<HTMLElement>('#comment-popover [role="textbox"]') ?? before
          )?.focus({ preventScroll: true });
          release();
        });
      },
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

  // A new thread's passage shows briefly, then returns to its resting style.
  useEffect(() => {
    if (target?.source !== "created") return;
    const subscription = timer(CREATED_FLASH_MS).subscribe(() =>
      setTarget((current) => (current === target ? null : current)),
    );
    return () => subscription.unsubscribe();
  }, [target]);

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
    selected: CommentDraftSelection & { label?: string },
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
      onError(error);
    }
  }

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

  function revealSourceUse(use: SourceUse | LibraryPinEntry, { close = false } = {}) {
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

  function resetPanels() {
    setPickingParagraph(false);
    pressedPassage.current = null;
    readingComment.current = false;
    composerRef.current?.reset();
    setTarget(null);
    setSidePanel(null);
    setSourceSelection(null);
  }

  return {
    sidePanel,
    commentsOpen,
    setCommentsOpen,
    sourcesOpen,
    pickingParagraph,
    setPickingParagraph,
    sourceSelection,
    target,
    hoveredThread,
    setLinkedThread,
    commentsButton,
    readingCommentButton,
    pressedPassage,
    composerRef,
    composer,
    composerState,
    openReadingDraft,
    beginReadingComment,
    startComment,
    closeComments,
    toggleComments,
    openSources,
    pageActionsTrigger,
    closeSources,
    revealSourceUse,
    selectThreadTarget,
    selectComment,
    revealComment,
    revealBlock,
    resetPanels,
  };
}
