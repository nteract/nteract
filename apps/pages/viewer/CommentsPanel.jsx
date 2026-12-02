// @ts-check
import {
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  ListChecks,
  MessageSquare,
  RotateCcw,
  X,
} from "lucide-react";
import * as A from "@automerge/automerge/slim";
import { decode } from "../model/wordgard-doc.mjs";
import { commentDecision } from "../model/comment-rules.mjs";
import { sameSpans } from "./wordgard-binding.mjs";
import { commentDraftText } from "../model/comment-text.mjs";
import { resolveCommentDraft } from "./comment-draft.mjs";
import { reloadGate } from "./build-freshness.mjs";
import { draftComment, draftRecord, draftText, hasDraftText } from "./comment-composer.mjs";
import { Store, useStore } from "./store.mjs";
import { PaneBack, PaneClose, PaneExpand, PaneHeader, PaneNavigation } from "./PaneHeader.jsx";
import { COMMENTS_SHEET_QUERY } from "./comments-layout.mjs";
import { CommentRichText } from "./CommentRichText.jsx";
import { Avatar, Message, MessageRuns, useNow } from "./CommentThreadParts.jsx";
import {
  attribution,
  passageExcerpt,
  plainText,
  relativeTime,
  replyAuthors,
  threadLocation,
  threadPreview,
  threadTitle,
} from "./comment-thread-display.mjs";
import {
  LIST,
  afterResolve,
  groupByHeading,
  navigate,
  position,
  reviewKey,
} from "./comment-nav.mjs";
import { PageExcerpt, PassageSnippet } from "./PageExcerpt.jsx";
import { threadMark } from "./comment-thread-mark.mjs";
import "./comments.css";

/**
 * @typedef {"open" | "mine" | "resolved"} CommentFilter
 * @typedef {import("./comment-nav.mjs").CommentNavState} CommentNavState
 * @typedef {import("./comment-nav.mjs").CommentReviewQueue} CommentReviewQueue
 * @typedef {import("./comment-composer.mjs").CommentComposer} CommentComposer
 * @typedef {import("./comment-composer.mjs").CommentComposerSnapshot} CommentComposerSnapshot
 * @typedef {import("./comment-composer.mjs").CommentDraftBody} CommentDraftBody
 * @typedef {import("./comment-composer.mjs").RichCommentDraft} RichCommentDraft
 * @typedef {import("../model/comment-text.mjs").CommentSpan} CommentSpan
 * @typedef {import("./CommentAvatar.jsx").CommentAuthor} CommentAuthor
 * @typedef {import("./comment-thread-display.mjs").ThreadLocation} ThreadLocation
 * @typedef {import("./CommentThreadParts.jsx").ThreadMessage} ThreadMessage
 * @typedef {import("react").CSSProperties & Record<string, string | undefined>} CustomStyle
 * @typedef {{
 *   id: string;
 *   author?: CommentAuthor;
 *   createdAt?: string | null;
 *   body?: string;
 *   deletedAt?: string | null;
 *   content_error?: unknown;
 *   [key: string]: unknown;
 * }} PanelMessage
 * @typedef {{
 *   id: string;
 *   state: CommentReviewQueue;
 *   messages: PanelMessage[];
 *   target?: {
 *     kind?: string;
 *     blockId?: string;
 *     anchor?: { blockId?: string };
 *     quote?: unknown;
 *   } | null;
 *   selectionContext?: {
 *     status: string;
 *     text?: string;
 *     start?: { blockId: string; offsetUtf16: number };
 *     end?: { blockId: string; offsetUtf16: number };
 *   } | null;
 *   [key: string]: unknown;
 * }} CommentThread
 * @typedef {{
 *   richText?: unknown;
 *   bodyFormat?: string;
 *   deletedAt?: unknown;
 *   [key: string]: unknown;
 * }} StoredCommentMessage
 * @typedef {{
 *   doc: import("../types/pages.d.ts").PageDoc;
 *   pageId?: string | null;
 *   canComment: boolean;
 *   canWrite?: boolean;
 *   commentsUnavailable?: boolean;
 *   access?: { role?: string; [key: string]: unknown } | null;
 *   comment: (input: Record<string, unknown>, spans?: readonly CommentSpan[]) => Promise<unknown>;
 *   commentMessage: (threadId: string, messageId: string) => StoredCommentMessage | null | undefined;
 *   retryComments: () => void;
 *   watchCommentDrafts?: (read: () => Record<string, unknown>[]) => (() => void) | void;
 * }} CommentSession
 * @typedef {{ id?: string | null; source?: string; request?: unknown }} CommentTarget
 * @typedef {{
 *   threadId: string;
 *   messageId: string;
 *   initial: A.Span[];
 *   initialFormat: string | undefined;
 *   parentModal: boolean;
 *   opener: HTMLButtonElement | null;
 * }} EditingMessageState
 * @typedef {{
 *   nav: CommentNavState;
 *   filter: CommentFilter;
 *   open: boolean;
 *   documentOrder: CommentThread[];
 * }} PanelSnapshot
 * @typedef {{ before: string; passage: string; after: string }} PassageExcerptData
 */

/** @type {CommentComposerSnapshot} */
const NO_COMPOSER_SNAPSHOT = { state: { name: "idle" }, composer: null, body: "" };
const NO_COMPOSER = new Store(NO_COMPOSER_SNAPSHOT);
/** @type {readonly CommentFilter[]} */
const FILTERS = ["open", "mine", "resolved"];

/** @param {unknown} error @returns {string} */
const errorMessage = (error) => {
  if (error && typeof error === "object" && "message" in error) {
    const message = /** @type {{ message?: unknown }} */ (error).message;
    return message === undefined ? "" : String(message);
  }
  return error === undefined || error === null ? "" : String(error);
};

/**
 * The comments panel: a list of threads grouped by the Page's headings, and
 * one thread drilled into from it (concept A). `navigate` in comment-nav.mjs
 * owns which view shows; this component renders it and runs the effects
 * (scroll, focus) after each transition. Reply drafts live here, keyed by
 * thread, so leaving a thread never loses one.
 *
 * `onRead({ thread_id, message_id })`, when given, hears which thread the
 * open panel shows and its newest message (threadMark), once per thread and
 * message while the tab is visible: the shell sends it to the comment inbox
 * as a read mark. A message that arrives while the tab is hidden is heard
 * when the tab shows again, if its thread still shows.
 *
 * `next(thread)`, when given, draws the thread view header's control to the
 * account's next waiting thread (NextWaiting.jsx) beside `thread`, while the
 * panel is open: closing it unmounts the control, which drops its read.
 */
/** @param {() => void} changed */
const subscribeVisibility = (changed) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};
const tabVisible = () => document.visibilityState !== "hidden";
/** Whether this tab can be seen (not `hidden`), following visibilitychange. */
function useTabVisible() {
  return useSyncExternalStore(subscribeVisibility, tabVisible, () => true);
}

/**
 * @param {{
 *   open: boolean;
 *   session: CommentSession;
 *   threads: CommentThread[];
 *   composer?: CommentComposer | null;
 *   target?: CommentTarget | null;
 *   principal?: string | null;
 *   hovered?: string | null;
 *   onClose: () => void;
 *   onComposeFromReading?: (() => void) | null;
 *   onReveal: (thread: CommentThread) => void;
 *   onSelect?: (threadId: string | null) => void;
 *   onRead?: (mark: { thread_id: string; message_id: string }) => void;
 *   next?: ((thread: CommentThread) => import("react").ReactNode) | null;
 * }} props
 */
export function CommentsPanel({
  open,
  session,
  threads,
  composer,
  target,
  principal = null,
  hovered = null,
  onClose,
  onComposeFromReading,
  onReveal,
  onSelect,
  onRead,
  next = null,
}) {
  /** @type {import("react").RefObject<HTMLDialogElement | null>} */
  const dialog = useRef(null);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const list = useRef(null);
  const [nav, dispatch] = useReducer(navigate, LIST);
  const [filter, setFilter] = useState(/** @type {CommentFilter} */ ("open"));
  const [editing, setEditing] = useState(/** @type {EditingMessageState | null} */ (null));
  /** @type {import("react").RefObject<string | null>} */
  const returnTo = useRef(null);
  // The inline composer (CommentPopover) owns new comments. The panel shows a
  // draft only after the popover closed with text in it.
  const draft = useStore(composer?.store ?? NO_COMPOSER);
  const keptDraft = draft.state.name === "dismissed" ? draft : null;
  const [mobile, setMobile] = useState(() => matchMedia(COMMENTS_SHEET_QUERY).matches);
  const [drafts, setDrafts] = useState(/** @type {Record<string, CommentDraftBody>} */ ({}));
  const [sending, setSending] = useState(/** @type {Record<string, boolean>} */ ({}));
  const [replyRequest, setReplyRequest] = useState(
    /** @type {{ id: string; at: number } | null} */ (null),
  );
  const now = useNow();
  const [expanded, setExpanded] = useState(false);
  // A modal sheet makes everything outside it inert, the inline composer
  // included. While the composer shows (open, sending, or reopened after a
  // failed send) the sheet stays non-modal under it; it turns modal once the
  // composer closes. Closing with text leaves the kept draft listed here.
  const composerShowing = draft.state.name === "open" || draft.state.name === "sending";
  const modal = editing?.parentModal ?? (mobile && !composerShowing);
  // At sheet width the composer covers this sheet, so keyboard focus must not
  // reach it: Tab could land on hidden controls, and Escape there would close
  // the panel instead of the composer. Beside the Page it stays usable.
  const inert = mobile && composerShowing;
  const [problem, setProblem] = useState("");
  const [changing, setChanging] = useState(/** @type {string | null} */ (null));
  useEffect(() => {
    const media = matchMedia(COMMENTS_SHEET_QUERY);
    const update = () => setMobile(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  useLayoutEffect(() => {
    if (!open) setEditing(null);
  }, [open]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const focused = element.contains(document.activeElement) ? document.activeElement : null;
    const textarea =
      focused?.tagName === "TEXTAREA" ? /** @type {HTMLTextAreaElement} */ (focused) : null;
    /** @type {[number, number, "forward" | "backward" | "none"] | null} */
    const selection = textarea
      ? [textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection]
      : null;
    const browserSelection = document.getSelection();
    const richSelection =
      focused?.closest(".comment-rich-editor") && browserSelection?.rangeCount
        ? browserSelection.getRangeAt(0).cloneRange()
        : null;
    // Keep the same forms mounted when the viewport changes. Only modality changes.
    if (element.open) element.close();
    if (open) {
      if (modal) element.showModal();
      else element.show();
      const focusable = /** @type {HTMLElement | null} */ (focused);
      if (focusable?.isConnected && element.contains(focusable)) {
        focusable.focus({ preventScroll: true });
        if (selection && textarea) textarea.setSelectionRange(...selection);
        if (
          browserSelection &&
          richSelection?.startContainer.isConnected &&
          richSelection.endContainer.isConnected
        ) {
          browserSelection.removeAllRanges();
          browserSelection.addRange(richSelection);
        }
      }
    }
  }, [open, modal]);
  useLayoutEffect(() => {
    // Focus left inside an inert subtree is dropped to the body. Hand it to
    // the composer, whose sheet now owns the keyboard.
    if (!inert) return;
    const active = document.activeElement;
    if (dialog.current?.contains(active) || !active || active === document.body) composer?.focus();
  }, [inert, composer]);
  // A passage clicked in the Page opens its thread. Selections made inside
  // the panel (hover, focus) only light the passage.
  useEffect(() => {
    if (target?.source !== "passage" || !target.id) return;
    const thread = threads.find((item) => item.id === target.id);
    if (thread) setFilter((current) => filterFor(thread, current, principal));
    dispatch({ type: "show", id: target.id, queue: thread?.state });
    // Only a new request should open a thread, not a thread list update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.id, target?.source, target?.request]);
  /** @param {string} id @param {CommentDraftBody} value */
  const changeDraft = (id, value) => setDrafts((previous) => ({ ...previous, [id]: value }));
  /** @param {string} id @param {boolean} value */
  const markSending = (id, value) =>
    setSending((previous) => {
      const next = { ...previous };
      if (value) next[id] = true;
      else delete next[id];
      return next;
    });
  // Drafts exist only in local UI, so a reload asks about every draft that
  // still has a place on screen: the inline composer's draft (in the popover,
  // or here once dismissed) and a reply on any thread, open or resolved. Each
  // of those stays reachable to copy or discard.
  const unsent = Boolean(
    (draft.composer && hasDraftText(draft.body)) || threads.some((t) => hasDraft(drafts[t.id])),
  );
  /** @type {import("react").RefObject<{ set: (value: boolean) => void; stop: () => void } | null>} */
  const draftSource = useRef(null);
  useEffect(() => {
    const source = reloadGate.watchDrafts();
    draftSource.current = source;
    return () => {
      draftSource.current = null;
      source.stop();
    };
  }, []);
  useEffect(() => draftSource.current?.set(unsent), [unsent]);
  // Reply drafts live only here. A refusal reads them into the recovery
  // archive before this panel unmounts.
  const replyDrafts = useRef({ drafts, threads });
  replyDrafts.current = { drafts, threads };
  useEffect(
    () =>
      session.watchCommentDrafts?.(() =>
        replyDrafts.current.threads
          .filter((thread) => hasDraft(replyDrafts.current.drafts[thread.id]))
          .map((thread) => {
            const value = replyDrafts.current.drafts[thread.id];
            return {
              kind: "reply",
              thread_id: thread.id,
              ...draftRecord(value),
              quote:
                thread.selectionContext?.status === "attached" ? thread.selectionContext.text : "",
            };
          }),
      ),
    [session],
  );
  let quote = keptDraft?.composer?.quote || "",
    draftProblem = "";
  if (keptDraft?.composer) {
    try {
      const resolved = resolveCommentDraft(
        session.doc,
        /** @type {import("./comment-draft.mjs").CommentDraft} */ (keptDraft.composer.draft),
      );
      quote =
        ("selected_text" in resolved ? resolved.selected_text?.replaceAll("\ufffc", "\n") : "") ||
        "";
    } catch (error) {
      draftProblem = errorMessage(error);
    }
  }
  function continueDraft() {
    if (onComposeFromReading) return onComposeFromReading();
    if (mobile) {
      onClose();
      requestAnimationFrame(() => composer?.reopen());
    } else composer?.reopen();
  }

  // Threads in document order, grouped under their headings.
  /** @param {CommentThread} thread */
  const locate = (thread) => threadLocation(session.doc, thread);
  const openThreads = threads.filter((thread) => thread.state === "open");
  const resolvedThreads = threads.filter((thread) => thread.state === "resolved");
  const mine = threads.filter((thread) => involves(thread, principal));
  const visible = filter === "resolved" ? resolvedThreads : filter === "mine" ? mine : openThreads;
  const groups = groupByHeading(visible, locate);

  const documentOrder = groupByHeading(threads, locate).flatMap((group) => group.threads);
  const unresolvedIds = documentOrder.filter((thread) => thread.state === "open").map((t) => t.id);
  const allIds = threads.map((thread) => thread.id);
  const idsKey = allIds.join("\n");
  useEffect(() => dispatch({ type: "sync", ids: idsKey ? idsKey.split("\n") : [] }), [idsKey]);
  const current = nav.name !== "list" ? (threads.find((t) => t.id === nav.id) ?? null) : null;
  const reviewNav = current && nav.name === "review" ? nav : null;
  const reviewing = Boolean(reviewNav);
  // Review steps through open threads, or through history when a resolved row is selected.
  const queue = reviewNav ? reviewNav.queue : filter;
  const stepIds = documentOrder
    .filter(
      (thread) =>
        thread.id === current?.id ||
        (queue === "mine" ? involves(thread, principal) : thread.state === queue),
    )
    .map((thread) => thread.id);
  const where = current ? position(nav, stepIds) : null;
  const resolvedDraft = resolvedThreads.some((t) => hasDraft(drafts[t.id]));

  // A resolve may finish after the reader moves or another thread changes.
  // Advance against the latest document order while the same queue is on screen.
  /** @type {import("react").RefObject<PanelSnapshot | null>} */
  const panel = useRef(null);
  useLayoutEffect(() => {
    panel.current = { nav, filter, open, documentOrder };
    return () => {
      panel.current = null;
    };
  });

  /** @param {CommentThread} thread */
  async function changeThread(thread) {
    setProblem("");
    setChanging(thread.id);
    try {
      await session.comment({
        action: thread.state === "open" ? "resolve" : "reopen",
        thread_id: thread.id,
      });
      const latest = panel.current;
      const stillHere = latest?.open && latest.nav === nav && latest.filter === filter;
      if (stillHere && thread.state === "open" && reviewing) {
        const queue = latest.documentOrder.filter((t) => t.state === "open" || t.id === thread.id);
        const next = afterResolve(
          thread.id,
          queue.map((t) => t.id),
        );
        if (next) dispatch({ type: "go", id: next, queue: "open" });
        else {
          setFilter("open");
          onSelect?.(null);
          dispatch({ type: "back" });
        }
      } else if (stillHere && reviewing && thread.state === "resolved") {
        dispatch({ type: "go", id: thread.id, queue: "open" });
      }
      requestAnimationFrame(() => {
        if (!dialog.current?.open) return;
        const active = /** @type {(Element & { disabled?: boolean }) | null} */ (
          document.activeElement
        );
        if (active && active !== document.body && dialog.current.contains(active)) {
          if (active.isConnected && !active.disabled) return;
        }
        const nextFocus = /** @type {HTMLElement | null} */ (
          dialog.current.querySelector(".thread-view .thread-state-action, .comments-back") ??
          dialog.current.querySelector(".comments-filter[aria-selected=true]")
        );
        nextFocus?.focus({ preventScroll: true });
      });
    } catch (error) {
      setProblem(errorMessage(error));
    } finally {
      setChanging(null);
    }
  }
  /** @param {CommentThread} thread */
  function reveal(thread) {
    if (mobile) {
      onClose();
      requestAnimationFrame(() => onReveal(thread));
    } else onReveal(thread);
  }
  /** @param {string} id @param {{ reply?: boolean }} [options] */
  function openThread(id, { reply = false } = {}) {
    dispatch({ type: "open", id, scroll: list.current?.scrollTop ?? 0 });
    if (reply) setReplyRequest({ id, at: performance.now() });
    if (target?.id !== id) onSelect?.(id);
  }
  function back() {
    returnTo.current = nav.name !== "list" ? nav.id : null;
    // Return to a list that shows the thread just left.
    if (current) setFilter((value) => filterFor(current, value, principal));
    dispatch({ type: "back" });
  }
  /** @param {-1 | 1} by */
  function step(by) {
    dispatch({ type: "step", by, ids: stepIds });
  }
  useEffect(() => {
    if (current && target?.id !== current.id) onSelect?.(current.id);
    // Light the passage of whichever thread is showing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id]);
  // The thread on screen, read through its newest message: again when a new
  // message arrives while it shows.
  const read =
    open && current
      ? threadMark(current, (id) => session.commentMessage(current.id, id), principal)
      : null;
  const readKey = read ? `${read.thread_id}\n${read.message_id}` : null;
  const tabShown = useTabVisible();
  useEffect(() => {
    if (read && tabShown) onRead?.(read);
    // Only a thread or message newly shown to the person is news.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readKey, tabShown]);
  // A comment kept from the inline composer lists at the top of the list;
  // return there so it isn't hidden behind an open thread.
  const keptKey = keptDraft ? keptDraft.composer : null;
  useEffect(() => {
    if (keptKey) dispatch({ type: "back" });
  }, [keptKey]);
  function startReview() {
    const id = current?.state === "open" ? current.id : unresolvedIds[0];
    if (!id) return;
    dispatch({ type: "review", id, scroll: list.current?.scrollTop ?? 0 });
    requestAnimationFrame(() => {
      const view = /** @type {HTMLElement | null} */ (
        dialog.current?.querySelector(".thread-view") ?? null
      );
      view?.focus({ preventScroll: true });
    });
  }
  // Each thread's view is keyed by its ID, so stepping in review replaces the
  // view that held focus and focus falls to the body, out of reach of the
  // dialog's review keys. Hand it to the new thread's view.
  useLayoutEffect(() => {
    if (!reviewing) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const view = /** @type {HTMLElement | null} */ (
      dialog.current?.querySelector(".thread-view") ?? null
    );
    view?.focus({ preventScroll: true });
  }, [reviewing, current?.id]);
  /** @param {"exit" | "next" | "previous" | "reply" | "resolve"} command */
  function reviewCommand(command) {
    switch (command) {
      case "next":
        return dispatch({ type: "step", by: 1, ids: stepIds });
      case "previous":
        return dispatch({ type: "step", by: -1, ids: stepIds });
      case "resolve":
        if (current?.state === "open" && session.canComment && changing !== current.id)
          changeThread(current);
        return;
      case "reply":
        if (current) setReplyRequest({ id: current.id, at: performance.now() });
        return;
      case "exit":
        dispatch({ type: "exit" });
        return;
    }
  }
  // Restore the list where it was and return focus to the thread just left.
  useLayoutEffect(() => {
    if (nav.name !== "list") return;
    if (list.current) list.current.scrollTop = nav.scroll;
    const id = returnTo.current;
    returnTo.current = null;
    if (id) {
      const row = /** @type {HTMLElement | null} */ (
        dialog.current?.querySelector(`.thread-row[data-thread-id="${CSS.escape(id)}"]`) ?? null
      );
      row?.focus({ preventScroll: true });
    }
  }, [nav]);

  /** @param {import("react").KeyboardEvent<HTMLDivElement>} event */
  function rowKeys(event) {
    const rows = /** @type {HTMLElement[]} */ ([
      ...(list.current?.querySelectorAll(".thread-row") ?? []),
    ]);
    const active = /** @type {HTMLElement | null} */ (document.activeElement);
    const index = active ? rows.indexOf(active) : -1;
    if (index < 0) return;
    /** @type {Record<string, number>} */
    const moves = { ArrowDown: 1, ArrowUp: -1 };
    const move = moves[event.key];
    if (move) {
      event.preventDefault();
      rows[Math.min(rows.length - 1, Math.max(0, index + move))]?.focus();
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      (event.key === "Home" ? rows[0] : rows.at(-1))?.focus();
      return;
    }
    if (event.key.toLowerCase() === "r" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const id = rows[index].dataset.threadId;
      const thread = id ? threads.find((item) => item.id === id) : undefined;
      if (id && thread?.state === "open" && session.canComment) {
        event.preventDefault();
        openThread(id, { reply: true });
      }
    }
  }

  /**
   * @param {CommentThread} thread
   * @param {ThreadMessage} message
   * @param {unknown} source
   */
  function editFor(thread, message, source) {
    const stored = /** @type {StoredCommentMessage | null | undefined} */ (source);
    if (
      !stored ||
      message.content_error ||
      !session.canComment ||
      !commentDecision({
        action: "edit",
        role: session.access?.role ?? "",
        principal,
        message,
      }).allowed
    )
      return null;
    return (
      <button
        type="button"
        className="subtle-button message-edit"
        aria-label={`Edit your comment: ${message.body?.slice(0, 60) || message.id}`}
        onClick={(event) => {
          const initial = A.spans(/** @type {A.Doc<unknown>} */ (stored), ["richText"]);
          const decoded = decode(initial);
          if (decoded.lossy || decoded.newer) {
            setProblem("This message contains formatting this editor cannot preserve.");
            return;
          }
          setEditing({
            threadId: thread.id,
            messageId: message.id,
            initial,
            initialFormat: stored.bodyFormat,
            parentModal: modal,
            opener: event.currentTarget,
          });
        }}
      >
        Edit
      </button>
    );
  }

  /** @param {CommentThread} thread */
  const threadView = (thread) => (
    <ThreadView
      key={thread.id}
      thread={thread}
      session={session}
      now={now}
      excerpt={passageExcerpt(session.doc, thread)}
      location={locate(thread)}
      editFor={(message, source) => editFor(thread, message, source)}
      changing={changing === thread.id}
      sending={Boolean(sending[thread.id])}
      value={drafts[thread.id] || ""}
      replyRequest={replyRequest?.id === thread.id ? replyRequest.at : null}
      onChange={(body) => changeDraft(thread.id, body)}
      onSending={(value) => markSending(thread.id, value)}
      onReveal={() => reveal(thread)}
      onChangeThread={() => changeThread(thread)}
    />
  );
  const split = expanded && !mobile && !reviewing;
  const showList = !current || split;
  const counts = { open: openThreads.length, mine: mine.length, resolved: resolvedThreads.length };
  return (
    <dialog
      ref={dialog}
      inert={inert}
      id="page-comments"
      className={
        "comments" +
        (mobile ? " comments-sheet" : expanded ? " comments-expanded" : "") +
        (current ? " comments-drilled" : "") +
        (split ? " comments-split" : "") +
        (reviewing ? " comments-review" : "")
      }
      aria-labelledby="comments-title"
      onClose={() => {
        if (!dialog.current?.open && open) onClose();
      }}
      onClick={(event) => {
        if (modal && event.target === dialog.current) onClose();
      }}
      onKeyDown={(event) => {
        if (reviewing) {
          const command = reviewKey(event);
          if (command) {
            event.preventDefault();
            reviewCommand(command);
            return;
          }
          if (event.key === "Escape") return;
        }
        if (
          current &&
          !event.defaultPrevented &&
          reviewKey(event) === "reply" &&
          current.state === "open" &&
          session.canComment
        ) {
          // In a thread, R starts a reply (in review it resolves).
          event.preventDefault();
          setReplyRequest({ id: current.id, at: performance.now() });
          return;
        }
        if (event.defaultPrevented || event.key !== "Escape") return;
        if (current && !split) {
          event.preventDefault();
          back();
        } else if (!modal) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      {reviewNav && current && where ? (
        <ReviewWorkspace
          current={current}
          ordered={documentOrder}
          queue={reviewNav.queue}
          where={where}
          locate={locate}
          now={now}
          drafts={drafts}
          problem={problem}
          canComment={session.canComment}
          changing={changing === current.id || Boolean(sending[current.id])}
          onGo={(thread) => dispatch({ type: "go", id: thread.id, queue: thread.state })}
          onStep={(by) => reviewCommand(by > 0 ? "next" : "previous")}
          onResolveNext={() => reviewCommand("resolve")}
          onExit={() => reviewCommand("exit")}
          onOpenInPage={() => {
            onClose();
            requestAnimationFrame(() => onReveal(current));
          }}
          onClose={onClose}
          threadView={threadView(current)}
        />
      ) : (
        <>
          {showList && (
            <section className="comments-list-pane" aria-label="Comment threads">
              <PaneHeader className="comments-heading">
                <h2 id="comments-title">
                  <MessageSquare size={17} aria-hidden="true" /> Comments
                </h2>
                {!mobile && (
                  <PaneExpand
                    className="comments-expand"
                    expanded={expanded}
                    name="comments"
                    onClick={() => setExpanded(!expanded)}
                  />
                )}
                {onComposeFromReading && !keptDraft && (
                  <button className="subtle-button" onClick={onComposeFromReading}>
                    New comment
                  </button>
                )}
                <PaneClose label="Close comments" onClick={onClose} />
              </PaneHeader>
              <div className="comments-filters">
                <div className="comments-segmented" role="tablist" aria-label="Show threads">
                  {FILTERS.map((name) => (
                    <button
                      key={name}
                      type="button"
                      role="tab"
                      aria-selected={filter === name}
                      className="comments-filter"
                      onClick={() => setFilter(name)}
                    >
                      {name === "open" ? "Open" : name === "mine" ? "Mine" : "Resolved"}
                      {name !== "mine" && (
                        <span className="comments-filter-count">{counts[name]}</span>
                      )}
                      {name === "resolved" && resolvedDraft && (
                        <span className="comments-filter-draft" title="Unsent reply">
                          ·
                        </span>
                      )}
                    </button>
                  ))}
                </div>
                {openThreads.length > 0 && (
                  <button
                    type="button"
                    className="icon-button comments-review-start"
                    aria-label="Review open threads"
                    title="Review open threads one at a time"
                    onClick={startReview}
                  >
                    <ListChecks size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="comments-body comments-list" ref={list} onKeyDown={rowKeys}>
                {problem && !current && (
                  <p role="alert" className="error">
                    {problem}
                  </p>
                )}
                {session.commentsUnavailable && (
                  <p role="alert" className="error comments-unavailable">
                    Comments couldn't load. You can still read the Page.{" "}
                    <button
                      type="button"
                      className="subtle-button"
                      onClick={() => session.retryComments()}
                    >
                      Try again
                    </button>
                  </p>
                )}
                {keptDraft && (
                  <section className="comment-kept-draft" aria-label="Unsent comment">
                    <p className="muted comment-kept-draft-label">Unsent comment</p>
                    {quote && <blockquote className="composer-context">{quote}</blockquote>}
                    {draftProblem && (
                      <p className="error" role="alert">
                        The original passage is unavailable. Select another passage and choose
                        Comment to move this draft there.
                      </p>
                    )}
                    <p className="comment-kept-draft-text">{draftText(keptDraft.body)}</p>
                    <div className="comment-form-actions">
                      {session.canComment && !draftProblem && (
                        <button type="button" className="primary" onClick={continueDraft}>
                          Continue
                        </button>
                      )}
                      <button
                        type="button"
                        className="subtle-button"
                        onClick={() => composer?.cancel()}
                      >
                        Discard
                      </button>
                    </div>
                  </section>
                )}
                {!visible.length && (
                  <p className="muted comments-empty">
                    {emptyText(filter, threads.length, session.canComment && !onComposeFromReading)}
                  </p>
                )}
                {groups.map((group) => (
                  <div className="comments-group-block" key={`group:${group.key}`}>
                    {group.heading !== "" && (
                      <p className="comments-group">
                        <span>{group.heading === null ? "Detached" : group.heading}</span>
                      </p>
                    )}
                    {group.threads.map((thread) => (
                      <ThreadRow
                        key={thread.id}
                        thread={thread}
                        now={now}
                        location={locate(thread)}
                        active={(current?.id ?? target?.id) === thread.id}
                        hovered={hovered === thread.id}
                        draft={hasDraft(drafts[thread.id])}
                        onOpen={() => openThread(thread.id)}
                        onHover={() => {
                          if (target?.id !== thread.id) onSelect?.(thread.id);
                        }}
                      />
                    ))}
                  </div>
                ))}
                {filter === "open" && resolvedThreads.length > 0 && (
                  <button
                    type="button"
                    className="comments-list-end"
                    onClick={() => setFilter("resolved")}
                  >
                    <CircleCheck size={14} aria-hidden="true" />
                    <span>
                      {resolvedThreads.length} resolved{" "}
                      {resolvedThreads.length === 1 ? "thread" : "threads"}
                      {resolvedDraft ? " · unsent reply" : ""}
                    </span>
                    <span className="comments-list-end-action">Show</span>
                  </button>
                )}
              </div>
              {!mobile && (
                <p className="comments-keys" aria-hidden="true">
                  <span>
                    <kbd>↑</kbd>
                    <kbd>↓</kbd> Move
                  </span>
                  <span>
                    <kbd>↵</kbd> Open
                  </span>
                  {session.canComment && (
                    <span>
                      <kbd>R</kbd> Reply
                    </span>
                  )}
                  <span className="comments-keys-end">
                    <kbd>esc</kbd> Close
                  </span>
                </p>
              )}
            </section>
          )}
          {current && !reviewing ? (
            <section className="comments-thread-pane" aria-label="Thread">
              <PaneHeader className="comments-heading comments-thread-nav">
                {split ? (
                  <span className="comments-split-title">Thread</span>
                ) : (
                  <PaneBack className="comments-back" onClick={back}>
                    All comments
                  </PaneBack>
                )}
                <PaneNavigation
                  className="comments-position"
                  position={where}
                  item="thread"
                  onStep={step}
                />
                {open && next?.(current)}
                {!split && !mobile && (
                  <PaneExpand
                    className="comments-expand"
                    name="comments"
                    onClick={() => setExpanded(true)}
                  />
                )}
                {!split && <PaneClose label="Close comments" onClick={onClose} />}
              </PaneHeader>
              {problem && (
                <p role="alert" className="error comments-thread-problem">
                  {problem}
                </p>
              )}
              {threadView(current)}
            </section>
          ) : (
            split && (
              <section className="comments-thread-pane comments-thread-empty" aria-label="Thread">
                <p className="muted">Choose a thread to read it here.</p>
              </section>
            )
          )}
        </>
      )}
      {editing && (
        <EditMessage
          key={`${editing.threadId}:${editing.messageId}`}
          session={session}
          {...editing}
          onClose={() => setEditing(null)}
        />
      )}
    </dialog>
  );
}

const hasDraft = hasDraftText;

/** Whether `principal` started or replied in a thread.
 * @param {CommentThread} thread
 * @param {string | null} principal
 * @returns {boolean} */
function involves(thread, principal) {
  return (
    Boolean(principal) &&
    thread.messages.some((message) => !message.deletedAt && message.author?.principal === principal)
  );
}

/** The filter that shows `thread`, keeping the current one when it does.
 * @param {CommentThread} thread
 * @param {CommentFilter} current
 * @param {string | null} principal
 * @returns {CommentFilter} */
function filterFor(thread, current, principal) {
  if (current === "mine" && involves(thread, principal)) return current;
  if (current === "resolved" && thread.state === "resolved") return current;
  if (current === "open" && thread.state === "open") return current;
  return thread.state === "resolved" ? "resolved" : "open";
}

/**
 * @param {CommentFilter} filter
 * @param {number} total
 * @param {boolean} canComment
 * @returns {string}
 */
function emptyText(filter, total, canComment) {
  if (filter === "resolved") return "No resolved threads.";
  if (filter === "mine") return "No threads you've started or replied to.";
  if (total) return "All caught up.";
  return canComment ? "No comments yet. Select text to add one." : "No comments yet.";
}

/**
 * Review (concept C): a full-width workspace. Threads to review on the left,
 * the passage live in its Page in the middle, and the conversation with
 * Resolve and next on the right. Keys: J/K move, R reply, E resolve and
 * next, Esc back to the panel.
 * @param {{
 *   current: CommentThread;
 *   ordered: CommentThread[];
 *   queue: CommentReviewQueue;
 *   where: { index: number; total: number };
 *   locate: (thread: CommentThread) => ThreadLocation;
 *   now: number;
 *   drafts: Record<string, CommentDraftBody>;
 *   problem: string;
 *   canComment: boolean;
 *   changing: boolean;
 *   onGo: (thread: CommentThread) => void;
 *   onStep: (by: -1 | 1) => void;
 *   onResolveNext: () => void;
 *   onExit: () => void;
 *   onOpenInPage: () => void;
 *   onClose: () => void;
 *   threadView: import("react").ReactNode;
 * }} props
 */
function ReviewWorkspace({
  current,
  ordered,
  queue,
  where,
  locate,
  now,
  drafts,
  problem,
  canComment,
  changing,
  onGo,
  onStep,
  onResolveNext,
  onExit,
  onOpenInPage,
  onClose,
  threadView,
}) {
  const byId = new Map(ordered.map((thread) => [thread.id, thread]));
  const open = ordered.filter((thread) => thread.state === "open");
  const resolved = ordered.filter((thread) => thread.state === "resolved");
  const done = resolved.length;
  const next =
    current.state === "open"
      ? afterResolve(
          current.id,
          open.map((t) => t.id),
        )
      : null;
  const upNext = next ? byId.get(next) : null;
  const location = locate(current);
  const path = location.headings;
  const groups = groupByHeading(open, locate);
  const [showResolved, setShowResolved] = useState(queue === "resolved");
  useEffect(() => {
    if (queue === "resolved") setShowResolved(true);
  }, [queue, current.id]);
  /** @param {CommentThread} thread */
  const row = (thread) => (
    <ThreadRow
      key={thread.id}
      thread={thread}
      now={now}
      location={locate(thread)}
      active={thread.id === current.id}
      draft={hasDraft(drafts[thread.id])}
      onOpen={() => onGo(thread)}
      onHover={() => {}}
    />
  );
  return (
    <>
      <div className="comments-heading review-heading">
        <h2 id="comments-title">
          <ListChecks size={17} aria-hidden="true" /> Review comments
        </h2>
        <span className="review-progress-label">
          <b>{done}</b> of {ordered.length} resolved
        </span>
        <span className="review-progress-bar" aria-hidden="true">
          <span style={{ width: `${ordered.length ? (done / ordered.length) * 100 : 0}%` }} />
        </span>
        <button type="button" className="subtle-button comments-back" onClick={onExit}>
          Exit review
        </button>
        <button className="icon-button" aria-label="Close comments" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="review-grid">
        <nav className="review-navigator" aria-label="Threads to review">
          <div className="comments-body comments-list">
            {groups.map((group) => (
              <div className="comments-group-block" key={`group:${group.key}`}>
                {group.heading !== "" && (
                  <p className="comments-group">
                    <span>{group.heading === null ? "Detached" : group.heading}</span>
                  </p>
                )}
                {group.threads.map(row)}
              </div>
            ))}
            {!open.length && <p className="muted comments-empty">All caught up.</p>}
            {resolved.length > 0 && (
              <>
                <button
                  type="button"
                  className="comments-list-end"
                  aria-expanded={showResolved}
                  onClick={() => setShowResolved((value) => !value)}
                >
                  {showResolved ? (
                    <ChevronDown size={14} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} aria-hidden="true" />
                  )}
                  <span>Resolved</span>
                  <span className="comments-filter-count">{resolved.length}</span>
                </button>
                {showResolved && resolved.map(row)}
              </>
            )}
          </div>
        </nav>
        <section className="review-context" aria-label="Passage in the Page">
          <div className="review-column-head">
            <span className="review-crumbs">
              {path.map((heading, i) => (
                <span key={i}>
                  {i > 0 && <ChevronRight size={13} aria-hidden="true" />}
                  <span className={i === path.length - 1 ? "here" : undefined}>{heading}</span>
                </span>
              ))}
            </span>
            <button type="button" className="subtle-button review-open-page" onClick={onOpenInPage}>
              Open in Page
            </button>
          </div>
          <PageExcerpt thread={current} />
        </section>
        <section className="review-conversation" aria-label="Conversation">
          <div className="review-column-head">
            <span className="comments-position">
              <b>{where.index}</b> of {where.total}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label="Previous thread"
              title="Previous thread (K)"
              disabled={where.index <= 1}
              onClick={() => onStep(-1)}
            >
              <ChevronUp size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Next thread"
              title="Next thread (J)"
              disabled={where.index === where.total}
              onClick={() => onStep(1)}
            >
              <ChevronDown size={16} aria-hidden="true" />
            </button>
          </div>
          {problem && (
            <p role="alert" className="error comments-thread-problem">
              {problem}
            </p>
          )}
          {threadView}
          {canComment && current.state === "open" && (
            <div className="review-dock">
              <button
                type="button"
                className="review-resolve-next"
                disabled={changing}
                onClick={onResolveNext}
              >
                <Check size={15} aria-hidden="true" /> Resolve and next <kbd>E</kbd>
              </button>
              {upNext ? (
                <span className="review-up-next">
                  <span className="review-up-next-label">Up next</span>
                  <Avatar author={upNext.messages[0]?.author} size={16} />
                  <span className="review-up-next-title">
                    {threadTitle(upNext.messages.find((m) => !m.deletedAt)?.body).title ||
                      "Comment"}
                  </span>
                </span>
              ) : (
                <span className="review-up-next review-up-next-label">Last open thread</span>
              )}
            </div>
          )}
        </section>
      </div>
      <footer className="review-keys" aria-hidden="true">
        <span>
          <kbd>J</kbd>
          <kbd>K</kbd> Next / previous thread
        </span>
        {canComment && (
          <>
            <span>
              <kbd>R</kbd> Reply
            </span>
            <span>
              <kbd>E</kbd> Resolve and next
            </span>
            <span>
              <kbd>⌘</kbd>
              <kbd>↵</kbd> Send
            </span>
          </>
        )}
        <span>
          <kbd>Esc</kbd> Back
        </span>
      </footer>
    </>
  );
}

/** One compact row in the thread list. Clicking opens the thread.
 * @param {{
 *   thread: CommentThread;
 *   now: number;
 *   location: ThreadLocation;
 *   active: boolean;
 *   hovered?: boolean;
 *   draft: boolean;
 *   onOpen: () => void;
 *   onHover: () => void;
 * }} props */
function ThreadRow({ thread, now, location, active, hovered = false, draft, onOpen, onHover }) {
  const messages = thread.messages.filter((message) => !message.deletedAt);
  const [first] = messages;
  const last = messages.at(-1);
  const { title } = threadTitle(first?.body);
  const preview = threadPreview(first?.body) || (title ? "" : plainText(first?.body));
  const replies = messages.length - 1;
  const repliers = replyAuthors(messages);
  const who = attribution(first?.author);
  const anchor = location.anchor;
  /** @type {CustomStyle} */
  const rowStyle = { "--rail": who.color };
  return (
    <button
      type="button"
      aria-current={active ? "true" : undefined}
      className={
        "thread-row" +
        (active ? " thread-row-active" : "") +
        (hovered ? " thread-row-hovered" : "") +
        (thread.state === "resolved" ? " resolved" : "") +
        (title.length > 42 ? " thread-row-two" : "")
      }
      style={rowStyle}
      data-thread-id={thread.id}
      onClick={onOpen}
      onPointerEnter={onHover}
      onFocus={onHover}
    >
      <Avatar author={first?.author} size={26} />
      <span className="thread-row-main">
        <span className="thread-row-line">
          <span className="thread-row-title">{title || "Comment"}</span>
          {draft && <span className="thread-row-draft">Draft</span>}
          {last?.createdAt && (
            <time className="thread-row-time" dateTime={last.createdAt}>
              {relativeTime(last.createdAt, now)}
            </time>
          )}
        </span>
        {preview && <span className="thread-row-preview">{preview}</span>}
        <span className="thread-row-meta">
          <span className={"thread-row-chip thread-row-chip-" + anchor.kind}>
            {anchor.kind === "block" && <ListChecks size={12} aria-hidden="true" />}
            <span>
              {anchor.kind === "selection"
                ? anchor.text
                : anchor.kind === "block"
                  ? anchor.label
                  : "Passage removed"}
            </span>
          </span>
          {replies > 0 && (
            <span className="thread-row-replies">
              <span className="thread-row-avatars" aria-hidden="true">
                {repliers.map((author, index) => (
                  <Avatar key={index} author={author} size={16} />
                ))}
              </span>
              <span className="thread-row-count">
                {replies}
                <span className="sr-only"> {replies === 1 ? "reply" : "replies"}</span>
              </span>
            </span>
          )}
        </span>
      </span>
      <ChevronRight size={14} className="thread-row-chevron" aria-hidden="true" />
    </button>
  );
}

/**
 * One thread, opened: its title, state and Resolve; the passage in its
 * paragraph; the conversation; and a reply composer docked at the bottom.
 * @param {{
 *   thread: CommentThread;
 *   session: CommentSession;
 *   now: number;
 *   excerpt: PassageExcerptData | null;
 *   location: ThreadLocation;
 *   editFor: (message: ThreadMessage, source: unknown) => import("react").ReactNode;
 *   changing: boolean;
 *   sending: boolean;
 *   value: CommentDraftBody;
 *   replyRequest: number | null;
 *   onChange: (body: CommentDraftBody) => void;
 *   onSending: (value: boolean) => void;
 *   onReveal: () => void;
 *   onChangeThread: () => void;
 * }} props
 */
function ThreadView({
  thread,
  session,
  now,
  excerpt,
  location,
  editFor,
  changing,
  sending,
  value,
  replyRequest,
  onChange,
  onSending,
  onReveal,
  onChangeThread,
}) {
  const messages = thread.messages.filter((message) => !message.deletedAt);
  const [first, ...replies] = messages;
  const { title } = threadTitle(first?.body);
  const canReply = session.canComment && thread.state === "open";
  // A typed reply that can't be sent (edits paused, access lost, or the
  // thread resolved) stays visible, read-only, so it can be copied or
  // discarded. Reload counts it until then.
  const keptDraft = !canReply && hasDraft(value);
  const [replying, setReplying] = useState(() => hasDraft(value));
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const form = useRef(null);
  /** @type {import("react").RefObject<HTMLButtonElement | null>} */
  const replyButton = useRef(null);
  useEffect(() => {
    if (replyRequest && canReply) setReplying(true);
  }, [replyRequest, canReply]);
  useEffect(() => {
    if (!replying || !replyRequest) return;
    const frame = requestAnimationFrame(() => {
      const textbox = /** @type {HTMLElement | null} */ (
        form.current?.querySelector('[role="textbox"]') ?? null
      );
      textbox?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [replying, replyRequest]);
  return (
    <div className="thread-view" data-thread-id={thread.id} tabIndex={-1}>
      <div className="thread-view-scroll">
        <header className="thread-view-head">
          <div className="thread-view-titles">
            <h3 className="thread-title">{title || "Comment"}</h3>
            {/* Resolve / Reopen already says which state it's in; without
                that button (viewers) a resolved thread still says so. */}
            {!session.canComment && thread.state === "resolved" && (
              <p className="thread-view-meta">
                <span className="thread-state thread-state-resolved">Resolved</span>
              </p>
            )}
          </div>
          {session.canComment && (
            <button
              type="button"
              className={"thread-state-action thread-state-action-" + thread.state}
              disabled={changing || sending}
              onClick={onChangeThread}
            >
              {thread.state === "open" ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <RotateCcw size={14} aria-hidden="true" />
              )}
              {thread.state === "open" ? "Resolve" : "Reopen"}
            </button>
          )}
        </header>
        <div className={"thread-passage thread-passage-" + location.anchor.kind}>
          {excerpt ? (
            <PassageSnippet thread={thread}>
              <p className="thread-passage-text">
                {excerpt.before}
                <mark>{excerpt.passage}</mark>
                {excerpt.after}
              </p>
            </PassageSnippet>
          ) : (
            <>
              {thread.target?.quote && (
                <blockquote className="thread-passage-text">
                  {String(thread.target.quote)}
                </blockquote>
              )}
              <p className="thread-passage-text thread-passage-removed">
                The passage this thread pointed at was removed.
              </p>
            </>
          )}
          {(location.anchor.kind !== "detached" || location.anchor.blockSurvives) && (
            <button type="button" className="thread-passage-jump quote" onClick={onReveal}>
              {location.anchor.kind === "detached" ? "Jump to block" : "Jump to passage"}
            </button>
          )}
        </div>
        <div className="thread-messages">
          {first && (
            <Message
              message={first}
              source={session.commentMessage(thread.id, first.id)}
              now={now}
              editFor={editFor}
            />
          )}
          {replies.length > 0 && (
            <>
              <p className="thread-divider">
                {replies.length} {replies.length === 1 ? "reply" : "replies"}
              </p>
              <div className="thread-replies">
                <MessageRuns
                  messages={replies}
                  sourceOf={(message) => session.commentMessage(thread.id, message.id)}
                  now={now}
                  editFor={editFor}
                />
              </div>
            </>
          )}
        </div>
      </div>
      {(canReply || keptDraft) && (
        <div className="thread-composer" ref={form}>
          {keptDraft && <p className="muted thread-kept-draft">Unsent reply</p>}
          {replying || keptDraft ? (
            <CommentForm
              label="Reply"
              compact
              value={value}
              onChange={onChange}
              disabled={!canReply}
              images={{ pageId: session.pageId, canUpload: session.canComment && session.canWrite }}
              onDiscard={() => {
                onChange("");
                if (!keptDraft) {
                  setReplying(false);
                  requestAnimationFrame(() => replyButton.current?.focus({ preventScroll: true }));
                }
              }}
              submit={(draft) => {
                const [content, spans] = draftComment(draft);
                return session.comment(
                  { action: "reply", thread_id: thread.id, ...content },
                  spans,
                );
              }}
              onBusyChange={onSending}
              onSuccess={() => {
                const restore = form.current?.contains(document.activeElement);
                setReplying(false);
                if (restore)
                  requestAnimationFrame(() => replyButton.current?.focus({ preventScroll: true }));
              }}
              onCancel={keptDraft ? undefined : () => setReplying(false)}
              cancelLabel="Hide reply"
            />
          ) : (
            <button
              ref={replyButton}
              type="button"
              className="thread-reply-button"
              aria-label={hasDraft(value) ? "Continue reply" : "Reply"}
              onClick={() => {
                setReplying(true);
                requestAnimationFrame(() => {
                  const textbox = /** @type {HTMLElement | null} */ (
                    form.current?.querySelector('[role="textbox"]') ?? null
                  );
                  textbox?.focus({ preventScroll: true });
                });
              }}
            >
              <span>
                {hasDraft(value)
                  ? "Continue reply"
                  : `Reply to ${attribution(messages.at(-1)?.author).name}…`}
              </span>
              <kbd aria-hidden="true">R</kbd>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * @param {{
 *   session: CommentSession;
 *   threadId: string;
 *   messageId: string;
 *   initial: A.Span[];
 *   initialFormat: string | undefined;
 *   opener: HTMLButtonElement | null;
 *   onClose: () => void;
 * }} props
 */
function EditMessage({ session, threadId, messageId, initial, initialFormat, opener, onClose }) {
  const [value, setValue] = useState(
    /** @returns {CommentDraftBody} */ () => ({
      spans: /** @type {readonly CommentSpan[]} */ (/** @type {unknown} */ (initial)),
      text: commentDraftText(
        /** @type {readonly CommentSpan[]} */ (/** @type {unknown} */ (initial)),
      ),
    }),
  );
  /** @type {import("react").RefObject<HTMLDialogElement | null>} */
  const form = useRef(null);
  const closing = useRef(false);
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    closing.current = false;
    const dialogEl = form.current;
    if (!dialogEl) return;
    if (!dialogEl.open) dialogEl.showModal();
    const textbox = /** @type {HTMLElement | null} */ (dialogEl.querySelector('[role="textbox"]'));
    textbox?.focus();
  }, []);
  function close() {
    if (closing.current) return;
    closing.current = true;
    const panel = form.current?.parentElement;
    if (form.current?.open) form.current.close();
    onClose();
    requestAnimationFrame(() => {
      const target = /** @type {HTMLElement | null | undefined} */ (
        opener?.isConnected ? opener : panel?.querySelector("button:not(:disabled)")
      );
      target?.focus({ preventScroll: true });
    });
  }
  const valueSpans = typeof value === "object" && value !== null ? value.spans : undefined;
  const dirty = valueSpans !== /** @type {unknown} */ (initial) && hasDraftText(value);
  function cancel() {
    if (!dirty || window.confirm("Discard your edits to this comment?")) close();
  }
  const currentDraft = useRef(value);
  currentDraft.current = value;
  useEffect(() => {
    if (!dirty) return;
    const gate = reloadGate.watchDrafts();
    gate.set(true);
    const stop = session.watchCommentDrafts?.(() => [
      {
        kind: "edit",
        thread_id: threadId,
        message_id: messageId,
        ...draftRecord(currentDraft.current),
      },
    ]);
    return () => {
      gate.stop();
      stop?.();
    };
  }, [session, threadId, messageId, dirty]);
  const live = () => session.commentMessage(threadId, messageId);
  const message = live();
  const removed = !message || Boolean(message.deletedAt);
  return (
    <dialog
      ref={form}
      className="message-edit-dialog"
      aria-label="Edit comment"
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) cancel();
      }}
      onClose={() => {
        if (!closing.current) close();
      }}
    >
      {removed && <p role="status">This comment was removed. You can copy your changes.</p>}
      <CommentForm
        label="Edit comment"
        submitLabel="Save"
        value={value}
        onChange={setValue}
        onBusyChange={setBusy}
        disabled={removed || !session.canComment}
        onCancel={cancel}
        copyOnError
        onSuccess={close}
        images={{ pageId: session.pageId, canUpload: session.canComment && session.canWrite }}
        submit={(draft) => {
          const current = live();
          if (!current || current.deletedAt)
            throw Error("This comment was removed. You can copy your changes.");
          if (
            current.bodyFormat !== initialFormat ||
            !sameSpans(A.spans(/** @type {A.Doc<unknown>} */ (current), ["richText"]), initial)
          )
            throw Error(
              "This comment changed while you were editing. Copy your changes and reopen the editor.",
            );
          const draftSpans = typeof draft === "object" && draft !== null ? draft.spans : undefined;
          return session.comment(
            { action: "edit", thread_id: threadId, message_id: messageId },
            draftSpans,
          );
        }}
      />
    </dialog>
  );
}

/**
 * @param {{
 *   label: string;
 *   value: CommentDraftBody;
 *   onChange: (value: CommentDraftBody) => void;
 *   submit: (value: CommentDraftBody) => Promise<unknown>;
 *   disabled?: boolean;
 *   onSuccess?: () => void;
 *   onCancel?: () => void;
 *   compact?: boolean;
 *   cancelLabel?: string;
 *   submitLabel?: string;
 *   onBusyChange?: (busy: boolean) => void;
 *   copyOnError?: boolean;
 *   onDiscard?: () => void;
 *   images?: { pageId?: string | null; canUpload?: boolean };
 * }} props
 */
function CommentForm({
  label,
  value,
  onChange,
  submit,
  disabled = false,
  onSuccess,
  onCancel,
  compact = false,
  cancelLabel = "Cancel",
  submitLabel = "Send",
  onBusyChange,
  copyOnError = false,
  onDiscard,
  images,
}) {
  const body = draftText(value);
  const ready = hasDraftText(value);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [draftError, setDraftError] = useState("");
  const [copied, setCopied] = useState(false);
  const mounted = useRef(true);
  useEffect(() => setCopied(false), [body]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function send() {
    if (busy || uploading || disabled || draftError || !ready) return;
    setBusy(true);
    onBusyChange?.(true);
    setError("");
    try {
      await submit(value);
      // The draft belongs to the panel, so a send that finishes after this
      // form unmounted (the thread was left mid-send) still clears it.
      onChange("");
      if (mounted.current) onSuccess?.();
    } catch (error) {
      if (mounted.current) setError(errorMessage(error));
    } finally {
      onBusyChange?.(false);
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <form
      className={compact ? "comment-reply-form" : undefined}
      onKeyDownCapture={(event) => {
        // Mod+Enter sends, as in the inline composer (CommentPopover). The
        // rich editor isn't a form control, so no key submits this form on
        // its own; capture keeps the editor from taking the key first.
        if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.altKey) return;
        event.preventDefault();
        event.stopPropagation();
        send();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <div>
        <span className={compact ? "sr-only" : undefined}>{label}</span>
        <CommentRichText
          label={label}
          value={value}
          onChange={onChange}
          onError={setDraftError}
          disabled={busy || disabled}
          images={images?.pageId ? { pageId: images.pageId, canUpload: images.canUpload } : null}
          onUploadingChange={setUploading}
        />
      </div>
      {(draftError || error) && (
        <p className="error" role="alert">
          {draftError || error}
        </p>
      )}
      <div className="comment-form-actions">
        <button
          className="primary comment-send"
          disabled={busy || uploading || disabled || Boolean(draftError) || !ready}
          title={submitLabel + " (⌘/Ctrl+Enter)"}
        >
          {submitLabel} <kbd aria-hidden="true">⌘↵</kbd>
        </button>
        {onCancel && (
          <button type="button" className="subtle-button" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
        )}
        {(disabled || (copyOnError && error)) && body.trim() && (
          <button
            type="button"
            className="subtle-button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(body);
                if (mounted.current) setCopied(true);
              } catch {
                if (mounted.current) setError("Couldn't copy. Select the text and copy it.");
              }
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
        )}
        {onDiscard && ready && (
          <button type="button" className="subtle-button" onClick={onDiscard} disabled={busy}>
            Discard
          </button>
        )}
      </div>
    </form>
  );
}
