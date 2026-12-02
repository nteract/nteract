// @ts-check
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Observable, animationFrameScheduler, auditTime, fromEvent, merge } from "rxjs";
import { resolveCommentDraft } from "./comment-draft.mjs";
import { hasDraftText } from "./comment-composer.mjs";
import { COMMENTS_SHEET_QUERY } from "./comments-layout.mjs";
import { commentPopoverPosition, commentSheetPosition, passageRect } from "./comment-popover.mjs";
import { visibleViewport } from "./selection-toolbar.mjs";
import { CommentRichText } from "./CommentRichText.jsx";
import { useStore } from "./store.mjs";
import "./comments.css";

/**
 * @typedef {import("./comment-composer.mjs").CommentComposer} CommentComposer
 * @typedef {import("./comment-composer.mjs").CommentDraftBody} CommentDraftBody
 * @typedef {import("./comment-composer.mjs").ComposerCapture} ComposerCapture
 * @typedef {import("./comment-composer-machine.mjs").CommentComposerState} CommentComposerState
 * @typedef {import("./comment-draft.mjs").CommentDraft} CommentDraft
 * @typedef {import("./comment-popover.mjs").ClientRectBox} ClientRectBox
 * @typedef {import("./comment-popover.mjs").CommentPopoverPlacement} CommentPopoverPlacement
 * @typedef {CommentPopoverPlacement | Readonly<{ placement: "detached"; left?: undefined; top?: undefined }>} PopoverPosition
 * @typedef {{ bottom: number; maxHeight: number }} SheetPlace
 * @typedef {{
 *   pageId: string;
 *   doc: import("../types/pages.d.ts").PageDoc;
 *   canComment?: boolean;
 *   canWrite?: boolean;
 * }} CommentPopoverSession
 * @typedef {{
 *   composer: CommentComposer;
 *   session: CommentPopoverSession;
 *   containerRef?: import("react").RefObject<Element | null> | null;
 * }} CommentPopoverProps
 */

export const COMMENT_POPOVER_LABEL = "Comment on selection";
export const PASSAGE_REMOVED_NOTE =
  "The original passage was removed or replaced. Select another passage and choose Comment to move this draft there.";
// Placement when the passage and its block are gone: the composer docks at
// the bottom center of the window so its text, note and Cancel stay usable.
/** @type {Readonly<{ placement: "detached" }>} */
const DETACHED = Object.freeze({ placement: "detached" });

/** @returns {boolean} */
function useSheetLayout() {
  const [sheet, setSheet] = useState(() => matchMedia(COMMENTS_SHEET_QUERY).matches);
  useEffect(() => {
    const media = matchMedia(COMMENTS_SHEET_QUERY);
    const update = () => setSheet(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return sheet;
}

/**
 * @param {typeof ResizeObserver | typeof MutationObserver | undefined} Observer
 * @param {Element | null | undefined} target
 * @param {MutationObserverInit} [options]
 * @returns {Observable<void>}
 */
const observe = (Observer, target, options) =>
  new Observable((subscriber) => {
    if (!target || typeof Observer !== "function") return;
    const observer = new Observer(() => subscriber.next());
    if (options) {
      const mutationObserver = /** @type {MutationObserver} */ (observer);
      mutationObserver.observe(target, options);
    } else {
      const resizeObserver = /** @type {ResizeObserver} */ (observer);
      resizeObserver.observe(target);
    }
    return () => observer.disconnect();
  });

/** Where the draft's passage is on screen: its highlighted segments, or the
 * block when the passage is not rendered.
 * @param {ParentNode | null} container
 * @param {string} blockId
 * @returns {(ClientRectBox & { align?: "start" | "end" }) | null}
 */
function anchorFor(container, blockId) {
  const marks = container?.querySelectorAll("[data-comment-draft]") ?? [];
  // An image or chart can span the entire page width. Its add-comment control is the
  // useful visual anchor, including when a saved draft is reopened.
  for (const mark of marks) {
    if (marks.length !== 1 || !mark.matches(".wordgard-view-node, .pages-image-node")) continue;
    const control = /** @type {HTMLElement | null} */ (mark.querySelector(".embed-comment"));
    if (control && !control.hidden) {
      const rect = control.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0)
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          align: "end",
        };
    }
  }
  const passage = passageRect([...marks].flatMap((mark) => [...mark.getClientRects()]));
  if (passage) return passage;
  return (
    container?.querySelector(`[data-block-id="${CSS.escape(blockId)}"]`)?.getBoundingClientRect() ??
    null
  );
}

const FOCUSABLE =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [contenteditable="true"], a[href], [tabindex]:not([tabindex="-1"])';
/** The composer's keyboard stops in document order.
 * @param {ParentNode | null} root
 * @returns {HTMLElement[]}
 */
function focusStops(root) {
  const elements = /** @type {HTMLElement[]} */ ([...(root?.querySelectorAll(FOCUSABLE) ?? [])]);
  return elements.filter((element) => !element.closest("[hidden]") && !element.closest("[inert]"));
}

/**
 * The inline comment composer. CommentComposer owns its lifecycle and draft;
 * this renders the popover beside the passage (or a bottom sheet on narrow
 * windows) while the composer is open or sending.
 * @param {CommentPopoverProps} props
 */
export function CommentPopover({ composer, session, containerRef }) {
  const { state, composer: current, body } = useStore(composer.store);
  if ((state.name !== "open" && state.name !== "sending") || !current) return null;
  return (
    <PopoverSurface
      composer={composer}
      session={session}
      containerRef={containerRef}
      state={state}
      current={current}
      body={body}
    />
  );
}

/**
 * @param {{
 *   composer: CommentComposer;
 *   session: CommentPopoverSession;
 *   containerRef?: import("react").RefObject<Element | null> | null;
 *   state: Extract<CommentComposerState, { name: "open" | "sending" }>;
 *   current: ComposerCapture;
 *   body: CommentDraftBody;
 * }} props
 */
function PopoverSurface({ composer, session, containerRef, state, current, body }) {
  /** @type {import("react").RefObject<HTMLDialogElement | null>} */
  const dialog = useRef(null);
  const sheet = useSheetLayout();
  // null only before the first layout pass, which runs before paint.
  const [position, setPosition] = useState(/** @type {PopoverPosition | null} */ (null));
  const [sheetPlace, setSheetPlace] = useState(/** @type {SheetPlace | null} */ (null));
  const [draftError, setDraftError] = useState("");
  const [uploading, setUploading] = useState(false);
  const sending = state.name === "sending";
  const draft = /** @type {CommentDraft} */ (current.draft);
  const blockId = draft.blockId;

  useLayoutEffect(() => {
    if (sheet) {
      setPosition(null);
      return;
    }
    const container = containerRef?.current ?? null;
    const place = () => {
      const element = dialog.current;
      if (!element) return;
      const box = element.getBoundingClientRect();
      const anchor = anchorFor(container, blockId);
      /** @type {PopoverPosition} */
      const next =
        (anchor &&
          commentPopoverPosition({
            anchor,
            align: anchor.align,
            width: box.width,
            height: box.height,
            viewport: visibleViewport(),
          })) ||
        DETACHED;
      setPosition((previous) =>
        previous?.left === next?.left &&
        previous?.top === next?.top &&
        previous?.placement === next?.placement
          ? previous
          : next,
      );
    };
    place();
    // Follow the passage through scrolling, resizing, the popover growing as
    // the draft does, and the Page re-rendering the highlight.
    const subscription = merge(
      fromEvent(window, "scroll", { capture: true, passive: true }),
      fromEvent(window, "resize"),
      window.visualViewport ? fromEvent(window.visualViewport, "resize") : [],
      window.visualViewport ? fromEvent(window.visualViewport, "scroll") : [],
      observe(globalThis.ResizeObserver, dialog.current),
      observe(globalThis.MutationObserver, container, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class"],
      }),
    )
      .pipe(auditTime(0, animationFrameScheduler))
      .subscribe(place);
    return () => subscription.unsubscribe();
  }, [sheet, containerRef, blockId, current.key]);

  useLayoutEffect(() => {
    // The sheet sits at the bottom of the visual viewport so an on-screen
    // keyboard that shrinks only that viewport doesn't cover its buttons.
    // Without visualViewport the stylesheet's `bottom: 0` applies.
    const viewport = window.visualViewport;
    if (!sheet || !viewport) {
      setSheetPlace(null);
      return;
    }
    const place = () => {
      const next = commentSheetPosition({
        visualViewport: viewport,
        layoutHeight: document.documentElement.clientHeight,
      });
      setSheetPlace((previous) =>
        previous?.bottom === next?.bottom && previous?.maxHeight === next?.maxHeight
          ? previous
          : next,
      );
    };
    place();
    const subscription = merge(fromEvent(viewport, "resize"), fromEvent(viewport, "scroll"))
      .pipe(auditTime(0, animationFrameScheduler))
      .subscribe(place);
    return () => subscription.unsubscribe();
  }, [sheet]);

  useEffect(() => {
    // A pointer outside the popover closes it and keeps the text. The pointer
    // decides where focus goes. Menus portaled from the comment editor land
    // inside this dialog, so they count as inside.
    const subscription = fromEvent(document, "pointerdown").subscribe((event) => {
      const target = /** @type {Node | null} */ (event.target);
      if (!dialog.current || dialog.current.contains(target)) return;
      composer.dismiss({ returnFocus: false });
    });
    return () => subscription.unsubscribe();
  }, [composer]);

  let draftProblem = "";
  let quote = current.quote;
  try {
    const resolved = resolveCommentDraft(session.doc, draft);
    if (
      "selected_text" in resolved &&
      resolved.selected_text &&
      !resolved.selected_text.includes("\ufffc")
    )
      quote = resolved.selected_text;
  } catch (error) {
    draftProblem = error instanceof Error ? error.message : String(error ?? "");
  }
  const disabled = sending || !session.canComment;
  const canSend = !disabled && !uploading && !draftProblem && !draftError && hasDraftText(body);
  // A draft whose passage went away can't be sent: comment-draft.mjs asks the
  // writer to choose a passage again rather than reattach or detach it.
  const resumed = state.name === "open" && Boolean(state.resumed);
  const stateError = state.name === "open" ? (state.error ?? "") : "";
  const error = draftProblem ? PASSAGE_REMOVED_NOTE : draftError || stateError;
  const detached = !sheet && position?.placement === "detached";

  return (
    <dialog
      ref={dialog}
      open
      id="comment-popover"
      className={
        "comment-popover" +
        (sheet ? " comment-popover-sheet" : detached ? " comment-popover-detached" : "")
      }
      aria-label={COMMENT_POPOVER_LABEL}
      data-placement={sheet ? "sheet" : (position?.placement ?? "pending")}
      style={
        sheet
          ? sheetPlace
            ? { bottom: sheetPlace.bottom, maxHeight: sheetPlace.maxHeight }
            : undefined
          : detached
            ? undefined
            : position
              ? { left: position.left, top: position.top }
              : { visibility: "hidden" }
      }
      onKeyDownCapture={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey) {
          event.preventDefault();
          event.stopPropagation();
          if (canSend) composer.submit();
        }
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented) return;
        if (event.key === "Tab" && sheet) {
          // The sheet covers the bottom of a narrow window. Tab and Shift+Tab
          // wrap inside it; Escape is the way out. Controls that use Tab
          // themselves (table cells) prevent the default first.
          const stops = focusStops(dialog.current);
          const active = /** @type {HTMLElement | null} */ (document.activeElement);
          const index = active ? stops.indexOf(active) : -1;
          const wrap = event.shiftKey ? index <= 0 : index === stops.length - 1;
          if (!stops.length || (index >= 0 && !wrap)) return;
          event.preventDefault();
          stops.at(event.shiftKey ? -1 : 0)?.focus();
          return;
        }
        if (event.key !== "Escape") return;
        event.preventDefault();
        composer.dismiss({ returnFocus: true });
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canSend) composer.submit();
        }}
      >
        {resumed && <p className="muted comment-kept-draft-label">Unsent comment</p>}
        {(sheet || resumed) && quote && (
          <blockquote className="composer-context">{quote}</blockquote>
        )}
        <CommentRichText
          label={COMMENT_POPOVER_LABEL}
          value={body}
          onChange={(nextDraft) => composer.change(nextDraft)}
          onError={setDraftError}
          disabled={disabled}
          images={{
            pageId: session.pageId,
            canUpload: Boolean(session.canComment && session.canWrite),
          }}
          onUploadingChange={setUploading}
        />
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="comment-form-actions comment-popover-actions">
          <button
            type="button"
            className="subtle-button"
            disabled={sending}
            onClick={() => composer.cancel()}
          >
            {resumed ? "Discard draft" : "Cancel"}
          </button>
          <button className="primary" disabled={!canSend}>
            {sending ? "Commenting…" : stateError ? "Retry" : "Comment"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
