// @ts-check
// Native transaction/selection approach adapted from rgbkrk/wordgard-automerge
// c9c6ea8 (BSD-3-Clause). See WORDGARD-NOTICE for attribution.
import { Fragment, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as A from "@automerge/automerge/slim";
import { Wordgard, Decoration, KeyBinding } from "wordgard/editor";
import { GardState, GardSelection, Transaction } from "wordgard/state";
import {
  Command,
  toggleMark,
  setTextblockType,
  toggleList,
  listIsActive,
  canAddMarkInRange,
} from "wordgard/command";
import { history, undo, redo, undoDepth, redoDepth } from "wordgard/history";
import { tables, addRow, addColumn, deleteRow, deleteColumn } from "wordgard/table";
import { insertTable, tablePresentation, tableKeys, selectedTable } from "./wordgard-tables.mjs";
import { TableMenu } from "./TableMenu.jsx";

// The phone bar's table actions, by MobileBar TABLE_ACTIONS name.
/** @type {Record<string, [import("wordgard/command").Command<"before" | "after">, "before" | "after"] | [import("wordgard/command").Command<null>]>} */
const TABLE_COMMANDS = {
  "row-after": [addRow, "after"],
  "row-before": [addRow, "before"],
  "column-after": [addColumn, "after"],
  "column-before": [addColumn, "before"],
  "row-delete": [deleteRow],
  "column-delete": [deleteColumn],
};
import { CODE_LANGUAGES, codeHighlighting } from "./code-highlight.mjs";
import { validAlignment, ALIGNMENTS } from "../model/node-registry.mjs";
import { MobileBar } from "./MobileBar.jsx";
import { paragraphTargets, registerMobilePassages } from "./mobile-passage.mjs";
import { mobileCommentScope } from "./mobile-comment.mjs";
import { MOBILE_EDITOR_QUERY } from "./visual-viewport.mjs";
import {
  resolveUploadPreview,
  setUploadPreview,
  uploadPreview,
  uploadPreviews,
} from "./upload-preview.mjs";
import { HighlightMenu } from "./HighlightMenu.jsx";
import { monotonicNow } from "./monotonic.mjs";
import { selectionHighlight, toggleHighlight } from "./highlight.mjs";
import { PROSE_ENTRY_ATTRIBUTES } from "./prose-entry.mjs";
import { codeBlockLanguage } from "wordgard/schema";
import {
  Paragraph,
  Heading,
  Strong,
  Emphasis,
  Strikethrough,
  Code,
  CodeBlock,
  BulletList,
  OrderedList,
} from "wordgard/types";
import {
  Bold,
  Italic,
  Strikethrough as StrikethroughIcon,
  Code as CodeIcon,
  List,
  ListOrdered,
  ListTodo,
  Undo2,
  Redo2,
  MessageSquarePlus,
  Link as LinkIcon,
  ImagePlus,
} from "lucide-react";
import {
  commitEditorTransactions,
  createWordgardBinding,
  wordgardCodeNewlines,
  wordgardForeignMarks,
  insertPlainLineBreak,
  remoteEditorPosition,
  wordgardHistory,
  wordgardListStarts,
} from "./wordgard-binding.mjs";
import {
  PagesDataframe,
  PagesImage,
  PagesView,
  PagesLink,
  TaskList,
  elements,
  pastedPageHTML,
} from "./wordgard-model.mjs";
import { wordgardViews } from "./wordgard-views.mjs";
import { viewHeights } from "./view-heights.mjs";
import { sourcesAnswer$ } from "./page-source-store.mjs";
import { DATASET_ACCEPT } from "../shared/dataset-assets.mjs";
import { markdownShortcuts } from "./wordgard-shortcuts.mjs";
import { displaySymbols } from "./wordgard-symbols.mjs";
import { clickBelowFinalBlock, exitBlock, leaveFinalBlock } from "./wordgard-leave-block.mjs";
import { codeIndentation, selectedCodeBlock } from "./wordgard-code-indent.mjs";
import { codeBrackets } from "./wordgard-code-brackets.mjs";
import { codeComments } from "./wordgard-code-comments.mjs";
import { codeWords } from "./wordgard-code-words.mjs";
import { projectChanges } from "./wordgard-projection.mjs";
import {
  createWordgardCollaboration,
  publishWordgardSelection,
  wordgardCommentSelection,
} from "./wordgard-collaboration.mjs";
import { wordgardWidgets, wordgardCodeLanguages } from "./wordgard-widgets.mjs";
import { wordgardDataframes } from "./wordgard-dataframes.mjs";
import { storedBinding } from "./dataframe-binding.mjs";
import { COMMENT_ACCESS_EVENT } from "./embed-discussion.mjs";
import { wordgardImages } from "./wordgard-images.mjs";
import { pageNodes } from "./wordgard-page-config.mjs";
import { selectionToolbarPosition, visibleViewport } from "./selection-toolbar.mjs";
import { linkDestination, openInNewTab, wantsNewTab } from "./link-destination.mjs";
import { pagesLinkShape } from "./page-link-shape.mjs";
import { linkAnchorRect, pageChits } from "./page-chits.mjs";
import { registerEditor } from "./editor-focus.mjs";
import { CurrentProject } from "./current-page.mjs";
import { LinkPopover } from "./LinkPopover.jsx";
import { collapseAtomOnLeave, selectedAtom, selectedImage } from "./image-selection.mjs";
import { bareLinkPaste } from "./bare-links.mjs";
import {
  IMAGE_ACCEPT,
  captureImageInsertion,
  createImageUploader,
  uploadFiles,
  resolveImageInsertion,
} from "./image-upload.mjs";
import {
  COPYING,
  createDataframeCopier,
  landHeldPaste,
  pastedSlice,
  readsPastedHTML,
} from "./dataframe-copy.mjs";
import { markCopiedHTML } from "./copy-registry.mjs";
import { caretGlideFor, createGlideRunner, mediaMatches$ } from "./caret-glide.mjs";
import { glideSettings } from "./feature-flags.mjs";
import { passageReveal } from "./comment-reveal.mjs";
import "./wordgard.css";

/**
 * @typedef {[string, string, import("lucide-react").LucideIcon]} ToolbarControl
 * @typedef {import("react").CSSProperties & Record<string, string | number | undefined>} CustomStyle
 * @typedef {{ href: string; title?: string | null }} LinkAttrs
 * @typedef {{
 *   first: A.Cursor;
 *   last: A.Cursor;
 *   width: number;
 *   object: string;
 *   attrs: LinkAttrs;
 *   existing: boolean;
 * }} PendingLinkState
 * @typedef {{ from: number; to: number; attrs: LinkAttrs }} ActiveLinkState
 * @typedef {{
 *   pending: boolean;
 *   message?: string;
 *   retryable?: boolean;
 *   target?: unknown;
 *   preview?: string | null;
 *   name?: string;
 * }} ImageUploadStatus
 * @typedef {(
 *   | { confirming: true; token: number; pending: true; message: string | null }
 *   | { confirming?: false; pending: boolean; message: string }
 * )} CopyStatusState
 * @typedef {{
 *   image: boolean;
 *   imageAlign: string;
 *   atom: "dataframe" | "chart" | "image" | null;
 *   table: boolean;
 *   codeBlock: boolean;
 *   nodeSelected: boolean;
 *   style: string;
 *   undo: boolean;
 *   redo: boolean;
 *   comment: boolean;
 *   commentScope: import("./mobile-comment.mjs").MobileCommentScope;
 *   link: boolean;
 *   bullet: boolean;
 *   ordered: boolean;
 *   task: boolean;
 *   highlight?: string | null;
 *   highlightPresent?: boolean;
 *   uploadPreview?: boolean;
 *   focused?: boolean;
 *   bold?: boolean;
 *   italic?: boolean;
 *   strike?: boolean;
 *   code?: boolean;
 *   [key: string]: unknown;
 * }} EditorFormatSnapshot
 * @typedef {{
 *   session: string;
 *   type?: "bar" | "dot" | "caret" | string;
 *   color?: { background?: string; foreground?: string } | null;
 *   title?: string;
 *   label?: string;
 *   idle?: boolean;
 *   displayName?: string;
 *   tag?: string;
 *   message?: string;
 *   anchor?: string;
 *   left: number;
 *   top: number;
 *   height?: number;
 *   labelOnLeft?: boolean;
 *   labelWidth?: number;
 * }} RemoteCaretDisplay
 * @typedef {{
 *   doc: import("../types/pages.d.ts").PageDoc;
 *   canWrite?: boolean;
 *   pageSources?: unknown;
 *   views?: unknown;
 *   sources?: {
 *     state$?: { state$: import("rxjs").Observable<import("./page-source-store.mjs").SourcesDocLookupState> };
 *   } | null;
 *   sync$?: {
 *     state$: import("rxjs").Observable<{ link?: string } | null | undefined>;
 *   } | null;
 *   identity?: { principal?: string | null } | null;
 *   presenceValue?: { block_id?: string } | null;
 *   publishPresence: (value: unknown) => void;
 *   watchPresence: (fn: () => void) => () => void;
 *   change: import("./wordgard-binding.mjs").BindingReplica["change"];
 *   observeChange: import("./wordgard-binding.mjs").BindingReplica["observeChange"];
 *   [key: string]: unknown;
 * }} WordgardReplica
 * @typedef {{
 *   replica: WordgardReplica;
 *   id: string;
 *   editable: boolean;
 *   commentable?: boolean;
 *   pickingParagraph?: boolean;
 *   toolbarHost?: Element | DocumentFragment | null;
 *   toolbarOpen?: boolean;
 *   threads?: readonly import("./comment-reveal.mjs").RevealThread[];
 *   commentTarget?: import("./comment-reveal.mjs").RevealTarget | null;
 *   commentDraft?: unknown;
 *   onError: (message: string) => void;
 *   onComment?: (selected: unknown, fromPicker?: boolean) => void;
 *   onRevealComment?: (thread: unknown, source: string) => void;
 *   onActivate?: () => void;
 *   onSelection?: (selected: unknown) => void;
 * }} WordgardEditorProps
 * @typedef {import("./embed-discussion.mjs").EmbedComments} EmbedComments
 * @typedef {import("./wordgard-binding.mjs").BindingChangeEvent} WordgardBindingEvent
 * @typedef {(options: {
 *   replica: WordgardReplica;
 *   id: string;
 *   getMap: () => unknown;
 *   getThreads: () => readonly import("./comment-reveal.mjs").RevealThread[];
 *   getTarget: () => import("./comment-reveal.mjs").RevealTarget | null | undefined;
 *   getDraft: () => unknown;
 * }) => ReturnType<typeof createWordgardCollaboration>} CreateWordgardCollaborationFn
 * @typedef {(options: {
 *   pageId?: string;
 *   sources?: unknown;
 *   binding?: unknown;
 * }) => import("wordgard/state").GardState.Extension} WordgardDataframesFn
 * @typedef {(options: {
 *   pageId?: string;
 *   comments?: EmbedComments | null;
 *   views?: unknown;
 *   sources?: unknown;
 *   sourcesAnswer$?: import("rxjs").Observable<import("./page-source-store.mjs").SourcesAnswerState> | null;
 *   heights?: ReturnType<typeof viewHeights> | null;
 * }) => import("wordgard/state").GardState.Extension} WordgardViewsFn
 * @typedef {(
 *   editor: import("wordgard/editor").Wordgard,
 *   bound: ReturnType<typeof createWordgardBinding>,
 *   transactions: readonly Transaction[],
 *   options: {
 *     annotations: readonly import("wordgard/state").Transaction.Annotation<unknown>[];
 *     undoHistory: ReturnType<typeof wordgardHistory>;
 *   },
 * ) => void} CommitEditorTransactionsFn
 */

/** @type {readonly [string, string][]} */
const styles = [
  ["p", "Paragraph"],
  ["h1", "Heading 1"],
  ["h2", "Heading 2"],
  ["h3", "Heading 3"],
  ["code", "Code block"],
];
// Toolbar order, by how often each is reached for: history, the text style,
// marks (the highlight menu follows inline code), lists, then the insert
// actions (table, image) at the far end. Comment always ends the bar.
/** @type {readonly ToolbarControl[]} */
const historyControls = [
  ["undo", "Undo", Undo2],
  ["redo", "Redo", Redo2],
];
/** @type {readonly ToolbarControl[]} */
const markControls = [
  ["bold", "Bold", Bold],
  ["italic", "Italic", Italic],
  ["strike", "Strikethrough", StrikethroughIcon],
  ["link", "Link", LinkIcon],
  ["code", "Inline code", CodeIcon],
];
/** @type {readonly ToolbarControl[]} */
const listControls = [
  ["bullet", "Bulleted list", List],
  ["ordered", "Numbered list", ListOrdered],
  ["task", "Task list", ListTodo],
];
// The plus marks an action that adds a comment. The header's Comments button,
// which shows the comments, keeps the plain bubble.
/** @type {ToolbarControl} */
const commentControl = ["comment", "Comment on selection", MessageSquarePlus];
// Link and Comment act on a selection; they aren't toggles.
const actions = new Set(["link", "comment"]);
/** @type {Record<string, import("wordgard/doc").Mark>} */
const marks = { bold: Strong, italic: Emphasis, strike: Strikethrough, code: Code };
// One rule for every block's editor, so a linked thread's passage comes
// into view once per visit (comment-reveal.mjs).
const revealPassage = passageReveal();
const remoteAnnotations = () => [Transaction.remote.of(true), Transaction.addToHistory.of(false)];
/** @param {boolean} editable */
const editConfig = (editable) => [
  GardState.readOnly.of(!editable),
  Wordgard.editable.of(editable),
  codeBlockLanguage(),
  ...(editable ? wordgardCodeLanguages(CODE_LANGUAGES) : []),
];

// A pending upload is on screen when the editor draws its inline preview.
// The preview clears itself when its insertion point is deleted; the status
// row, with Cancel, then shows again.
/** @param {import("wordgard/editor").Wordgard | null | undefined} editor @returns {boolean} */
const previewShown = (editor) => !!editor?.state.field(uploadPreview, false);

/** @param {unknown} error @returns {string} */
const errorMessage = (error) => {
  if (error && typeof error === "object" && "message" in error) {
    const message = /** @type {{ message?: unknown }} */ (error).message;
    return message === undefined ? "" : String(message);
  }
  return error === undefined || error === null ? "" : String(error);
};

/** Wordgard's text-formatting keys: marks and Ctrl-Shift-0..6 headings. */
const NODE_TEXT_KEYS = [
  "Mod-b",
  "Mod-i",
  "Mod-u",
  "Mod-`",
  ...Array.from({ length: 7 }, (_, level) => `Ctrl-Shift-${level}`),
];
/** @param {WordgardEditorProps} props */
export function WordgardEditor(props) {
  const {
    replica,
    id,
    editable,
    // A commenter's read-only block still offers Comment on a selection.
    commentable = editable,
    pickingParagraph = false,
    toolbarHost,
    toolbarOpen = false,
    threads,
    commentTarget,
    commentDraft,
  } = props;
  // The toolbar shows for an editor, or with only Comment for a commenter.
  const toolbarUsable = editable || commentable;
  const latest = useRef(props);
  const uploadReplica = /** @type {import("./image-upload.mjs").ImageUploadReplica} */ (
    /** @type {unknown} */ (replica)
  );
  latest.current = props;
  // The Project whose content this is, if it is one (current-page.mjs).
  /** @type {import("react").RefObject<string | null>} */
  const currentProject = useRef(null);
  currentProject.current = useContext(CurrentProject);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const mount = useRef(null);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const caretLayer = useRef(null);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const ghostLayer = useRef(null);
  /** @type {import("react").RefObject<import("wordgard/editor").Wordgard | null>} */
  const view = useRef(null);
  /** @type {import("react").RefObject<ReturnType<typeof createWordgardBinding> | null>} */
  const binding = useRef(null);
  /** @type {import("react").RefObject<ReturnType<typeof createWordgardCollaboration> | null>} */
  const collaboration = useRef(null);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const toolbar = useRef(null);
  /** @type {import("react").RefObject<HTMLInputElement | null>} */
  const imageInput = useRef(null);
  /** @type {import("react").RefObject<ReturnType<typeof createImageUploader> | null>} */
  const imageUploader = useRef(null);
  /** @type {import("react").RefObject<ReturnType<typeof createDataframeCopier> | null>} */
  const dataframeCopier = useRef(null);
  /** @type {import("react").RefObject<ReturnType<typeof captureImageInsertion> | null>} */
  const imageTarget = useRef(null);
  const permissions = useRef(GardState.Compartment.define());
  const [format, setFormat] = useState(/** @type {EditorFormatSnapshot | null} */ (null));
  const [floating, setFloating] = useState(
    /** @type {import("./selection-toolbar.mjs").ToolbarPosition | null} */ (null),
  );
  const [contextualToolbar, setContextualToolbar] = useState(false);
  const [remoteCarets, setRemoteCarets] = useState(/** @type {RemoteCaretDisplay[]} */ ([]));
  const [link, setLink] = useState(/** @type {ActiveLinkState | null} */ (null));
  const [editingLink, setEditingLink] = useState(false);
  const [imageStatus, setImageStatus] = useState(/** @type {ImageUploadStatus | null} */ (null));
  const [copyStatus, setCopyStatus] = useState(/** @type {CopyStatusState | null} */ (null));
  const [mobile, setMobile] = useState(() => matchMedia(MOBILE_EDITOR_QUERY).matches);
  const [barFocus, setBarFocus] = useState(false);
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const mobileBar = useRef(null);
  // Agent caret glide is an experiment; with it off the caret layer is unchanged.
  const glide = glideSettings();
  const flushGlide = useRef(() => {});
  const [generation, reset] = useState(0);
  /** @type {import("react").RefObject<PendingLinkState | null>} */
  const pendingLink = useRef(null);
  const refresh = useRef(() => {});
  const positionToolbar = useRef(() => {});
  /** @param {unknown} error */
  const report = (error) =>
    latest.current.onError(error instanceof Error ? error.message : String(error));
  // Answer a held paste's question for the token it was shown with. The
  // answer buttons go away with the question; if one of them still has
  // focus then, focus returns to the editor, so typing continues after the
  // paste. Focus the person moved elsewhere stays there.
  /**
   * @param {import("react").MouseEvent<HTMLButtonElement>} event
   * @param {(copier: ReturnType<typeof createDataframeCopier>) => unknown} answer
   */
  function answerCopy(event, answer) {
    const button = event.currentTarget;
    const copier = dataframeCopier.current;
    if (!copier) return;
    answer(copier);
    if (button.ownerDocument.activeElement === button && copier.state.name !== "confirming")
      view.current?.focus();
  }
  function comment() {
    const editor = view.current;
    const { editable: canEdit, commentable: canComment = canEdit } = latest.current;
    if (!editor || !(canEdit || canComment) || !binding.current) return false;
    const selected = wordgardCommentSelection(replica, id, editor, binding.current.current.map);
    if (!selected) return false;
    latest.current.onComment?.(selected);
    return true;
  }
  // Add Comment always starts a new thread; the separate chart count opens
  // an existing discussion. Both use the same node's native comment anchors.
  /**
   * @param {unknown} type
   * @returns {EmbedComments}
   */
  function embedComments(type) {
    const allowed = () => !!(latest.current.commentable ?? latest.current.editable);
    return {
      allowed,
      count(dom) {
        const editor = view.current;
        const node = /** @type {Node | null | undefined} */ (dom);
        if (!editor || !node || !editor.dom.contains(node)) return 0;
        return collaboration.current?.commentsAtPosition(editor.posAtDOM(node, 0)).length ?? 0;
      },
      show(dom) {
        const editor = view.current;
        const node = /** @type {Node | null | undefined} */ (dom);
        if (!editor || !node || !editor.dom.contains(node) || !allowed()) return;
        const thread = collaboration.current?.commentAtPosition(editor.posAtDOM(node, 0));
        if (thread) latest.current.onRevealComment?.(thread, "passage");
      },
      open(dom) {
        const editor = view.current;
        const node = /** @type {Node | null | undefined} */ (dom);
        if (!editor || !node || !editor.dom.contains(node) || !allowed()) return;
        const position = editor.posAtDOM(node, 0);
        const docNode = editor.state.doc.nodeAt(position);
        if (!docNode || docNode.type !== type) return;
        editor.dispatch({ selection: GardSelection.node(position, docNode) });
        editor.focus();
        comment();
      },
    };
  }
  // The phone bar's Comment: the selection, or else the caret's whole
  // paragraph. The desktop toolbar's Comment needs a selection.
  function commentHere() {
    const editor = view.current;
    if (!editor) return false;
    if (comment()) return true;
    const block = editor.state.sel.head.textblockParent;
    if (!block || block.end <= block.start) return false;
    const { anchor, head } = editor.state.selection;
    editor.dispatch({ selection: { anchor: block.start, head: block.end } });
    if (comment()) return true;
    editor.dispatch({ selection: { anchor, head } });
    return false;
  }
  /** @param {import("react").SyntheticEvent<HTMLDivElement>} event */
  function pickParagraph(event) {
    if (event.type === "keydown") {
      const keyEvent = /** @type {import("react").KeyboardEvent} */ (
        /** @type {unknown} */ (event)
      );
      if (!["Enter", " "].includes(keyEvent.key)) return;
    }
    const targetEl = /** @type {{ closest?: (selector: string) => Element | null } | null} */ (
      event.target
    );
    const paragraph = targetEl?.closest?.("[data-comment-paragraph]");
    if (!paragraph) return;
    event.preventDefault();
    event.stopPropagation();
    const editor = view.current;
    const hit = editor?.nodeFromDOM(paragraph);
    if (!editor || !hit || !hit.node.isPlot || !hit.node.isTextblock || !binding.current) return;
    const selected = wordgardCommentSelection(replica, id, editor, binding.current.current.map, {
      anchor: hit.pos + 1,
      head: hit.pos + hit.node.length - 1,
    });
    if (selected) latest.current.onComment?.(selected, true);
  }
  /** @param {number} [position] */
  function openLink(position) {
    const editor = view.current,
      current = binding.current?.current,
      native = replica.doc;
    if (!editor || !current) return;
    const path = ["blocks", id, "richText"],
      selection = editor.state.selection;
    let from = current.map.wgToAm[selection.from],
      to = current.map.wgToAm[selection.to];
    const at = current.map.wgToAm[position ?? selection.head];
    const existing = A.marks(native, path).find(
      (mark) => mark.name === "link" && mark.start <= at && mark.end >= at,
    );
    if (existing) {
      from = existing.start;
      to = existing.end;
    }
    if (to <= from || from === undefined || to === undefined) return;
    const text = native.blocks[id].richText.slice(from, to),
      width = [...text].at(-1)?.length;
    if (!width) return;
    /** @type {LinkAttrs} */
    let attrs = { href: "", title: null };
    if (existing) {
      try {
        attrs = JSON.parse(/** @type {string} */ (existing.value));
      } catch {
        return;
      }
    }
    const objectId = A.getObjectId(native.blocks[id], "richText");
    if (!objectId) return;
    pendingLink.current = {
      first: A.getCursor(native, path, from, "after"),
      last: A.getCursor(native, path, to - width, "before"),
      width,
      object: objectId,
      attrs,
      existing: !!existing,
    };
    setLink({ from: current.map.amToWg[from], to: current.map.amToWg[to], attrs });
    setEditingLink(!existing);
  }
  /** @param {string | null} href @returns {boolean} */
  function changeLink(href) {
    if (!latest.current.editable || !pendingLink.current || !binding.current) return false;
    const saved = pendingLink.current,
      native = replica.doc,
      path = ["blocks", id, "richText"];
    if (A.getObjectId(native.blocks[id], "richText") !== saved.object)
      throw Error("The link passage was replaced. Select it again.");
    const from = A.getCursorPosition(native, path, saved.first),
      last = A.getCursorPosition(native, path, saved.last);
    if (
      A.getCursor(native, path, from, "after") !== saved.first ||
      A.getCursor(native, path, last, "before") !== saved.last ||
      last < from
    )
      throw Error("The link passage was removed. Select it again.");
    if (href !== null && !linkDestination(href, location.href))
      throw Error("Use a valid http, https, mailto, or relative link.");
    const editor = view.current,
      map = binding.current.current.map;
    const start = map.amToWg[from],
      end = map.amToWg[last + saved.width];
    if (!editor || start === undefined || end === undefined)
      throw Error("The link passage is no longer visible. Select it again.");
    // Keep native cursor validation, then use the editor transaction so link
    // changes participate in the same local undo history as typing.
    editor.dispatch({
      changes: {
        from: start,
        to: end,
        ...(href === null
          ? { remove: PagesLink.of(saved.attrs) }
          : { add: PagesLink.of({ ...saved.attrs, href }) }),
      },
      userEvent: "input.link",
      annotations: history.isolate.of(true),
    });
    return true;
  }
  useEffect(() => {
    if (!mount.current || !replica.doc?.blocks[id]) return;
    setLink(null);
    pendingLink.current = null;
    let alive = true,
      writing = false,
      // Local transactions the binding refused: a held paste checks this to
      // tell whether its own transaction was accepted.
      refused = 0,
      lastPresence = "",
      lastPresenceAt = 0;
    const bound = createWordgardBinding(replica, id);
    binding.current = bound;
    const undoHistory = wordgardHistory();
    const createCollab = /** @type {CreateWordgardCollaborationFn} */ (
      /** @type {unknown} */ (createWordgardCollaboration)
    );
    const createDataframes = /** @type {WordgardDataframesFn} */ (
      /** @type {unknown} */ (wordgardDataframes)
    );
    const createViews = /** @type {WordgardViewsFn} */ (/** @type {unknown} */ (wordgardViews));
    const commitTransactions = /** @type {CommitEditorTransactionsFn} */ (
      /** @type {unknown} */ (commitEditorTransactions)
    );
    const collab = createCollab({
      replica,
      id,
      getMap: () => bound.current.map,
      getThreads: () => latest.current.threads ?? [],
      getTarget: () => latest.current.commentTarget,
      getDraft: () => latest.current.commentDraft,
    });
    collaboration.current = collab;
    /** @param {File[]} files @param {number} [position] */
    const acceptImages = (files, position) => {
      if (!files.length) return false;
      if (!latest.current.editable || replica.canWrite === false) {
        setImageStatus({
          pending: false,
          message: "You need edit access to add images or datasets.",
          retryable: false,
        });
        return true;
      }
      try {
        const target = captureImageInsertion(
          uploadReplica,
          id,
          editor,
          bound.current.map,
          position,
        );
        imageUploader.current?.start(files, target);
      } catch (error) {
        setImageStatus({ pending: false, message: errorMessage(error), retryable: false });
      }
      return true;
    };
    // A paste or drop holding tables from another Page waits while their
    // data copies to this Page (dataframe-copy.mjs). Anything else, or a
    // paste while one is copying, takes the editor's own path, where such a
    // table lands as its title.
    // A paste replaces the selection (`from` to `to`); a drop lands at one
    // point. `at` is where Wordgard reads the paste's context: in a code
    // block, or for paste-as-plain-text, it reads text and this stays out.
    /**
     * @param {DataTransfer | null} transfer
     * @param {{ from: number; to?: number; at?: number; plain?: boolean }} options
     */
    const acceptDataframes = (transfer, { from, to = from, at = from, plain = false }) => {
      if (!transfer || !latest.current.editable || replica.canWrite === false) return false;
      if (!readsPastedHTML(editor.state, transfer, { at, plain })) return false;
      /** @param {number} position */
      const capture = (position) =>
        captureImageInsertion(uploadReplica, id, editor, bound.current.map, position);
      return (
        dataframeCopier.current?.accept(transfer.getData("text/html"), () => {
          const end = capture(to);
          return { from: from === to ? end : capture(from), to: end };
        }) ?? false
      );
    };
    const editor = Wordgard.create({
      parent: mount.current,
      doc: bound.current.doc,
      config: [
        ...pageNodes(),
        markdownShortcuts(),
        tables({ cellContent: "inline", cellSpanning: false }),
        tablePresentation,
        // Before the table keys: in a code block Tab indents.
        codeIndentation,
        codeBrackets,
        codeComments,
        codeWords,
        tableKeys,
        GardState.schemaElement.of(elements),
        // A link to another Page or a Project gets its glyph and the hover
        // card's hooks; this Page's own links are section links, and a
        // Project's content leaves links to its Project plain.
        pagesLinkShape({
          currentPageId: () => replica.doc.page_id ?? null,
          currentProjectId: () => currentProject.current,
        }),
        // A bare link to another Page or a Project draws as a chit.
        pageChits({
          currentPageId: () => replica.doc.page_id ?? null,
          currentProjectId: () => currentProject.current,
        }),
        wordgardWidgets(),
        // Every table draws its pinned asset (dataframe-binding.mjs); a
        // source binding draws through the Page's source store.
        createDataframes({
          pageId: replica.doc.page_id,
          sources: replica.pageSources ?? null,
          binding: storedBinding,
        }),
        // Every view node draws its chart from the Page's view and source
        // documents; the chart chunk loads near the viewport. Each embed
        // reserves the height this browser last drew its chart at, for this
        // account and Page.
        createViews({
          comments: embedComments(PagesView),
          views: replica.views ?? null,
          sources: replica.pageSources ?? null,
          sourcesAnswer$:
            replica.sources?.state$ && replica.sync$
              ? sourcesAnswer$(replica.sources.state$.state$, replica.sync$.state$)
              : null,
          heights: viewHeights(typeof window === "undefined" ? undefined : window, {
            account: replica.identity?.principal,
            pageId: replica.doc.page_id,
          }),
        }),
        // A click selects an image while editing and expands it while
        // reading; Expand and Comment sit in its corner.
        wordgardImages({ expand: true, comments: embedComments(PagesImage) }),
        wordgardCodeNewlines,
        wordgardForeignMarks,
        wordgardListStarts,
        codeHighlighting,
        displaySymbols,
        uploadPreviews,
        undoHistory.extension,
        // A block decode couldn't draw as stored opens read-only.
        permissions.current.of(editConfig(latest.current.editable && !bound.current.lossy)),
        Wordgard.clipboardInputHTMLFilter.of((html) => pastedPageHTML(html, replica.doc.page_id)),
        // A copy or cut holding this Page's tables is recorded, and the
        // clipboard says so, so a paste into another Page can bring their
        // data (copy-registry.mjs).
        Wordgard.clipboardOutputHTMLFilter.of((html) =>
          markCopiedHTML(html, replica.doc.page_id ?? "", { title: replica.doc.title }),
        ),
        // A pasted URL becomes a bare link.
        bareLinkPaste(),
        Wordgard.domEventObserver("focusout", (event, wg) => {
          collapseAtomOnLeave(wg, event);
        }),
        Wordgard.domEventHandler(
          "paste",
          (event) =>
            acceptImages(uploadFiles(event.clipboardData)) ||
            acceptDataframes(event.clipboardData, {
              from: editor.state.selection.replacementRange.from,
              to: editor.state.selection.replacementRange.to,
              plain:
                /** @type {{ inputState?: { shiftKey?: boolean } }} */ (
                  /** @type {unknown} */ (editor)
                ).inputState?.shiftKey === true,
            }),
        ),
        Wordgard.domEventHandler("drop", (event) => {
          const files = uploadFiles(event.dataTransfer);
          const position = () =>
            editor.posAtCoords({ x: event.clientX, y: event.clientY })?.pos ??
            editor.state.selection.head;
          // Wordgard's own drop reads HTML through clipboardInputHTMLFilter,
          // so a dataframe from another Page that doesn't copy drops as its
          // title.
          if (!files.length)
            return acceptDataframes(event.dataTransfer, {
              from: position(),
              at: editor.state.selection.head,
            });
          return acceptImages(files, position());
        }),
        KeyBinding.of({
          key: "Mod-k",
          run: () => {
            // A link would replace a selected node; take the key and do nothing.
            if (!(editor.state.selection instanceof GardSelection.Node)) openLink();
            return true;
          },
        }),
        KeyBinding.of({ key: "Mod-Alt-m", run: () => comment() }),
        // Wordgard's heading keys retype the textblock around a selected
        // inline image; its mark keys have nothing to mark. Take them, and do
        // nothing, while a node is selected.
        // Highest precedence: Wordgard's schema keymaps would run first.
        GardState.prec.highest(
          NODE_TEXT_KEYS.map((key) =>
            KeyBinding.of({
              key,
              run: () => editor.state.selection instanceof GardSelection.Node,
            }),
          ),
        ),
        KeyBinding.of({ key: "Shift-Enter", run: insertPlainLineBreak }),
        KeyBinding.of({ key: "Mod-Enter", run: exitBlock, allowDefault: true }),
        KeyBinding.of({ key: "ArrowDown", run: leaveFinalBlock, allowDefault: true }),
        Wordgard.domEventHandler("mousedown", (event) => clickBelowFinalBlock(editor, event)),
        KeyBinding.of({
          key: "Mod-Shift-h",
          // On a selected node, take the key and do nothing: returning false
          // would let the browser run its own Cmd-Shift-H (Safari and Chrome
          // on macOS open the home page).
          run: () =>
            editor.state.selection instanceof GardSelection.Node ||
            (latest.current.editable && Command.dispatch(editor, toggleHighlight)),
        }),
        Wordgard.contentAttributes.of({ "aria-label": "Document text", ...PROSE_ENTRY_ATTRIBUTES }),
        // Wordgard rewrites the editor element's class on focus, so classes
        // added to editor.dom directly don't last. Add them here.
        Wordgard.editorAttributes.of({ class: "wordgard-document" }),
        // On phones the compact bar and the header cover the visual viewport's
        // edges; keep the caret clear of both when scrolling it into view.
        Wordgard.coveredMargins.of(() => {
          const bar = mobileBar.current?.getBoundingClientRect();
          // The pinned toolbar and the reload banner stick below the header.
          const header = document.querySelector(".app-header")?.getBoundingClientRect();
          const stack = document.querySelector(".status-stack")?.getBoundingClientRect();
          const covered = Math.max(header?.bottom ?? 0, stack?.bottom ?? 0);
          const viewport = window.visualViewport;
          const bottomEdge = viewport ? viewport.offsetTop + viewport.height : innerHeight;
          return {
            top: Math.max(0, covered - (viewport?.offsetTop ?? 0)),
            bottom: bar ? Math.max(0, bottomEdge - bar.top) : 0,
          };
        }),
        // Wordgard 0.7.0's scrollTo shrinks the caret's rect by the covered
        // margins where it should grow it, so with any covered margin the
        // caret can stop under the header or the bar; margins taller than a
        // line flip the rect and skip the scroll entirely. Desktop's header
        // has the same bug. On phones, scroll the caret between the header
        // and the bar here first; Wordgard's own pass then finds it in view
        // and only handles horizontal scrolling. This handler can go once
        // Wordgard grows the rect by the margins.
        Wordgard.scrollHandler.of((wg, target) => {
          const scrollTarget =
            /** @type {{ from: number; to: number; assoc: 1 | -1 | undefined; spec: import("wordgard/editor").Wordgard.ScrollSpec }} */ (
              /** @type {unknown} */ (target)
            );
          const scrollView =
            /** @type {import("wordgard/editor").Wordgard & { getScrollMargins: () => { top: number; bottom: number } }} */ (
              /** @type {unknown} */ (wg)
            );
          if (scrollTarget.spec.y !== "nearest" || !matchMedia(MOBILE_EDITOR_QUERY).matches)
            return false;
          const start = scrollView.coordsAtPos(
            scrollTarget.from,
            scrollTarget.from === scrollTarget.to ? scrollTarget.assoc : 1,
          );
          const end =
            scrollTarget.from === scrollTarget.to
              ? start
              : scrollView.coordsAtPos(scrollTarget.to, -1);
          if (!start || !end) return false;
          const margins = scrollView.getScrollMargins();
          const viewport = window.visualViewport;
          const visibleTop = (viewport?.offsetTop ?? 0) + margins.top;
          const visibleBottom =
            (viewport ? viewport.offsetTop + viewport.height : innerHeight) - margins.bottom;
          const top = Math.min(start.top, end.top),
            bottom = Math.max(start.bottom, end.bottom),
            margin = scrollTarget.spec.yMargin ?? 5;
          if (top < visibleTop) window.scrollBy(0, top - visibleTop - margin);
          else if (bottom > visibleBottom) window.scrollBy(0, bottom - visibleBottom + margin);
          return false;
        }),
        Wordgard.exceptionSink.of(report),
        Wordgard.transactionListener.of((transactions) => {
          if (!alive) return;
          writing = true;
          try {
            commitTransactions(editor, bound, transactions, {
              annotations: remoteAnnotations(),
              undoHistory,
            });
          } catch (error) {
            refused++;
            report(error);
          } finally {
            writing = false;
          }
          // The local write is in Automerge now: put a pending upload preview
          // back on its native cursor, exactly where the image will land.
          if (transactions.some((tr) => tr.docChanged) && editor.state.field(uploadPreview))
            queueMicrotask(() => {
              if (alive && editor.state.field(uploadPreview))
                editor.dispatch({
                  effects: resolveUploadPreview.of(null),
                  annotations: Transaction.addToHistory.of(false),
                });
            });
        }),
        Wordgard.updateListener.of(() => refresh.current()),
        Decoration.Range.source.of(() => collab.ranges()),
      ],
    });
    view.current = editor;
    // A card or menu that closes gives focus back here (editor-focus.mjs).
    const forgetEditor = registerEditor(editor);
    const forgetPassages = registerMobilePassages(editor, replica, id, () => bound.current.map);
    setImageStatus(null);
    imageTarget.current = null;
    const uploader = createImageUploader({
      replica: uploadReplica,
      getEditor: () => editor,
      getMap: () => bound.current.map,
      isCurrent: () =>
        alive &&
        view.current === editor &&
        binding.current === bound &&
        latest.current.replica === replica &&
        latest.current.id === id &&
        latest.current.editable,
      onState: (/** @type {ImageUploadStatus | null} */ state) => {
        setImageStatus(state);
        if (view.current !== editor) return;
        // Draw the pending upload inline where the image will land. If the
        // insertion point can't be resolved, the status row stays as the fallback.
        /** @type {import("./upload-preview.mjs").UploadPreviewInput | null} */
        let preview = null;
        if (state?.pending && state.target) {
          const target = /** @type {import("./image-upload.mjs").ImageInsertionTarget} */ (
            state.target
          );
          preview = {
            // The binding updates its map before the editor sees a change.
            resolve: () => resolveImageInsertion(uploadReplica, target, bound.current.map),
            src: state.preview ?? "",
            name: state.name ?? "",
            message: state.message ?? "",
            onCancel: () => uploader.cancel(),
          };
          try {
            preview.resolve();
          } catch {
            preview = null;
          }
        }
        if (preview || editor.state.field(uploadPreview))
          editor.dispatch({
            effects: setUploadPreview.of(preview),
            annotations: Transaction.addToHistory.of(false),
          });
      },
    });
    imageUploader.current = uploader;
    setCopyStatus(null);
    /** @type {Document | null} */
    let detached = null;
    const copier = createDataframeCopier({
      pageId: replica.doc.page_id ?? "",
      insert: (html, target, copied) => {
        const pageId = replica.doc.page_id;
        if (
          !alive ||
          view.current !== editor ||
          binding.current !== bound ||
          !latest.current.editable ||
          editor.state.readOnly
        )
          throw Error("The Page changed before the paste landed. Paste again.");
        detached ??= document.implementation.createHTMLDocument("");
        const filters = editor.state.facet(Wordgard.clipboardInputFilter.reader);
        const slice = pastedSlice(editor.state, pastedPageHTML(html, pageId, undefined, copied), {
          document: detached,
          filters,
        });
        landHeldPaste({
          replica,
          target: /** @type {import("./dataframe-copy.mjs").HeldPasteTarget} */ (target),
          map: bound.current.map,
          slice,
          selection: editor.state.selection,
          // Transaction listeners run inside dispatch, so a refusal is
          // counted before it returns.
          dispatch: (spec) => {
            const before = refused;
            editor.dispatch(spec);
            return refused === before;
          },
        });
      },
      onState: (state) =>
        setCopyStatus(
          state.name === "confirming"
            ? { confirming: true, token: state.token, pending: true, message: copier.question }
            : state.name === "copying"
              ? { pending: true, message: COPYING }
              : state.name === "failed"
                ? { pending: false, message: state.message }
                : null,
        ),
    });
    dataframeCopier.current = copier;
    /** @type {number | null} */
    let caretFrame = null;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let beatTimer;
    const reducedMotion = glide.enabled ? matchMedia("(prefers-reduced-motion: reduce)") : null;
    const motion = reducedMotion
      ? caretGlideFor(replica, {
          settings: glide,
          now: monotonicNow,
          reducedMotion$: mediaMatches$(reducedMotion),
        })
      : null;
    const glideRunner =
      motion &&
      createGlideRunner({
        layer: caretLayer.current,
        ghostLayer: ghostLayer.current,
        settings: glide,
        onSettled: (session, anchor) => motion.settle(session, anchor),
        isCurrent: (effect) => motion.current(effect),
      });
    // Turning on reduced motion snaps every caret to its anchor.
    const glideCancels = motion?.cancels$.subscribe((effects) => glideRunner?.run(effects));
    // Glide effects wait in the runner for React to draw each caret at its
    // new position.
    /** @type {RemoteCaretDisplay[] | null} */
    let measuredCarets = null;
    flushGlide.current = () => {
      if (alive) glideRunner?.flush();
    };
    const measureCarets = () => {
      if (!alive || caretFrame !== null) return;
      caretFrame = requestAnimationFrame(() => {
        caretFrame = null;
        if (!alive || !caretLayer.current) return;
        const origin = caretLayer.current.getBoundingClientRect();
        // The text column: wg-content's inline padding is caret room outside
        // it (wordgard.css), and the reading bar and image dot sit on its edges.
        const content = editor.contentDOM.getBoundingClientRect(),
          padding = getComputedStyle(editor.contentDOM);
        const bounds = {
          top: content.top,
          bottom: content.bottom,
          left: content.left + parseFloat(padding.paddingLeft),
          right: content.right - parseFloat(padding.paddingRight),
        };
        const visibleTop = Math.max(0, bounds.top),
          visibleBottom = Math.min(innerHeight, bounds.bottom);
        // Glide positions are article-relative, so they hold across blocks and scrolling.
        const article = motion
          ? (mount.current?.closest("article")?.getBoundingClientRect() ?? { left: 0, top: 0 })
          : null;
        /** @type {import("./caret-glide.mjs").ObservedCaret[]} */
        const agentCarets = [];
        /** @type {RemoteCaretDisplay[]} */
        const next = collab.carets().flatMap((/** @type {Record<string, unknown>} */ rawPeer) => {
          const peer =
            /** @type {{ session: string; type?: string; from?: number; to?: number; position?: number; tag?: string; anchor?: string; color?: { background?: string; foreground?: string } | null; title?: string; label?: string; idle?: boolean; displayName?: string; message?: string }} */ (
              rawPeer
            );
          try {
            if (peer.type === "dot")
              return [{ ...peer, left: bounds.right - origin.left, top: bounds.top - origin.top }];
            if (peer.type === "bar") {
              const first = editor.coordsAtPos(peer.from ?? 0),
                last = editor.coordsAtPos(peer.to ?? 0);
              if (!first || !last || last.bottom < visibleTop || first.top > visibleBottom)
                return [];
              return [
                {
                  ...peer,
                  left: bounds.left - origin.left,
                  top: first.top - origin.top,
                  height: Math.max(last.bottom - first.top, first.bottom - first.top),
                },
              ];
            }
            const rect = editor.coordsAtPos(peer.position ?? 0);
            if (!rect) return [];
            if (motion && article && peer.tag === "agent" && peer.anchor && rect.bottom > rect.top)
              agentCarets.push({
                session: peer.session,
                anchor: peer.anchor,
                x: rect.left - article.left,
                y: rect.top - article.top,
                height: rect.height,
              });
            const visibleLeft = Math.max(0, bounds.left),
              visibleRight = Math.min(innerWidth, bounds.right),
              labelOnLeft = rect.left - visibleLeft > visibleRight - rect.left;
            if (
              rect.bottom <= rect.top ||
              rect.bottom < Math.max(0, bounds.top) ||
              rect.top > Math.min(innerHeight, bounds.bottom) ||
              rect.left < visibleLeft ||
              rect.left > visibleRight
            )
              return [];
            return [
              {
                ...peer,
                left: rect.left - origin.left,
                top: rect.top - origin.top,
                height: rect.height,
                labelOnLeft,
                labelWidth: Math.min(
                  220,
                  labelOnLeft ? rect.left - visibleLeft : visibleRight - rect.left,
                ),
              },
            ];
          } catch {
            return [];
          }
        });
        setRemoteCarets((previous) =>
          JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
        );
        if (motion && glideRunner && article) {
          const effects = motion.observe(id, agentCarets);
          glideRunner.queue(effects, {
            x: origin.left - article.left,
            y: origin.top - article.top,
          });
          // Unchanged carets mean no render, so run the effects now.
          const changed = JSON.stringify(measuredCarets) !== JSON.stringify(next);
          measuredCarets = next;
          if (!changed) flushGlide.current();
        }
        // An agent's select beat collapses to a caret on its own schedule.
        clearTimeout(beatTimer);
        const beat = collab.nextRepaint();
        if (beat !== null) beatTimer = setTimeout(repaint, Math.max(16, beat + 16));
      });
    };
    const repaint = () => {
      if (alive && !editor.composing) editor.dispatch({ annotations: remoteAnnotations() });
      measureCarets();
    };
    const stop = bound.observe((/** @type {WordgardBindingEvent} */ event) => {
      if (writing || !alive) return;
      try {
        collab.observeChange(event);
        /** @type {((cx: import("wordgard/state").GardSelection.Context) => GardSelection) | undefined} */
        let selection;
        const { anchor, head } = editor.state.selection;
        // Let Wordgard map a selected node (an image, a dataframe, a rule) through the
        // projection change set. Rebuilding it as a text range would bring back text
        // controls on peer edits.
        if (
          !(editor.state.selection instanceof GardSelection.Node) &&
          event.nativeBefore &&
          event.nativeAfter &&
          !event.changes.empty
        ) {
          const path = ["blocks", id, "richText"];
          try {
            const caret = anchor === head;
            const a = remoteEditorPosition(event, path, anchor, { caret }),
              h = caret ? a : remoteEditorPosition(event, path, head);
            selection = (cx) =>
              GardSelection.range(GardSelection.near(cx, a).anchor, GardSelection.near(cx, h).head);
          } catch {
            /* Wordgard maps the selection through its change set. */
          }
        }
        editor.dispatch({
          // The binding's change set starts from its previous tree; reuse it
          // when the editor shows that same tree.
          changes:
            editor.state.doc === event.before.doc
              ? event.changes
              : projectChanges(editor.state.doc, event.after.doc),
          selection,
          // The native cursor can move even when the rendered text is equal
          // (a peer deletes one "a" and adds another), so re-resolve always.
          effects: editor.state.field(uploadPreview) ? resolveUploadPreview.of(null) : [],
          annotations: [...remoteAnnotations(), history.isolate.of(true)],
        });
        if (!event.changes.empty && latest.current.threads?.length)
          queueMicrotask(() => {
            if (!alive) return;
            for (const button of editor.dom.querySelectorAll(".embed-comment"))
              button.dispatchEvent(new Event(COMMENT_ACCESS_EVENT));
          });
      } catch (error) {
        report(error);
      }
    });
    const stopPresence = replica.watchPresence(repaint);
    refresh.current = () => {
      if (!alive) return;
      const state = editor.state,
        selection = state.selection;
      const saved = pendingLink.current;
      if (saved) {
        try {
          const native = replica.doc,
            path = ["blocks", id, "richText"];
          if (A.getObjectId(native.blocks[id], "richText") !== saved.object)
            throw Error("Link object changed");
          const from = A.getCursorPosition(native, path, saved.first),
            last = A.getCursorPosition(native, path, saved.last);
          if (
            last < from ||
            A.getCursor(native, path, from, "after") !== saved.first ||
            A.getCursor(native, path, last, "before") !== saved.last
          )
            throw Error("Link passage removed");
          if (saved.existing) {
            const currentMark = A.marks(native, path).find(
              (mark) =>
                mark.name === "link" && mark.start <= from && mark.end >= last + saved.width,
            );
            if (
              !currentMark ||
              JSON.stringify(JSON.parse(/** @type {string} */ (currentMark.value))) !==
                JSON.stringify(saved.attrs)
            )
              throw Error("Link changed");
          }
          const map = bound.current.map,
            start = map.amToWg[from],
            end = map.amToWg[last + saved.width];
          if (start === undefined || end === undefined || start > state.doc.length)
            throw Error("Link no longer visible");
          setLink((previous) =>
            previous && (previous.from !== start || previous.to !== end)
              ? { ...previous, from: start, to: end }
              : previous,
          );
        } catch {
          pendingLink.current = null;
          setLink(null);
        }
      }
      const selected = wordgardCommentSelection(replica, id, editor, bound.current.map);
      // A commenter's read-only block activates on a selection, so its
      // Comment button has somewhere to show.
      if (!editor.hasFocus && selected && !latest.current.editable && latest.current.commentable)
        latest.current.onActivate?.();
      if (editor.hasFocus) {
        latest.current.onActivate?.();
        latest.current.onSelection?.(selected);
        const presenceKey = `${selection.anchor}:${selection.head}:${A.getHeads(replica.doc).join()}`;
        if (presenceKey !== lastPresence || monotonicNow() - lastPresenceAt > 10000) {
          lastPresence = presenceKey;
          lastPresenceAt = monotonicNow();
          publishWordgardSelection(replica, id, editor, bound.current.map);
        }
      }
      const block = state.sel.head.textblockParent?.node;
      const image = selectedImage(state);
      const imageParam = image?.node.isLeaf
        ? /** @type {{ align?: unknown } | null | undefined} */ (image.node.param)
        : null;
      /** @type {EditorFormatSnapshot} */
      const snapshot = {
        image: !!image,
        imageAlign: validAlignment(imageParam?.align) ? String(imageParam?.align) : "inline",
        // A selected image or dataframe: text style, marks and lists don't apply.
        atom:
          selectedAtom(state)?.node.type === PagesDataframe
            ? "dataframe"
            : selectedAtom(state)?.node.type === PagesView
              ? "chart"
              : selectedImage(state)
                ? "image"
                : null,
        table: !!selectedTable(state),
        // A selection inside one code block. Code text carries no marks
        // (wordgardCodeNewlines), so the mark controls don't apply. `code`
        // itself is the inline code mark's state.
        codeBlock: !!selectedCodeBlock(state),
        // Any node selection (an image, a dataframe, an unknown block, a
        // rule): commands that format, wrap or replace the selection don't
        // apply. `atom` only names the kinds that have a label.
        nodeSelected: state.selection instanceof GardSelection.Node,
        style:
          block?.type === Heading
            ? `h${block.tag.param}`
            : block?.type === CodeBlock.type
              ? "code"
              : "p",
        undo: undoDepth(state) > 0,
        redo: redoDepth(state) > 0,
        comment: !!selected,
        commentScope: mobileCommentScope({
          selected: !!selected,
          paragraphText: block?.textContent(),
        }),
        link: !!selected || !!PagesLink.isInSet(state.sel.activeMarks),
        bullet: listIsActive(BulletList)(state),
        ordered: listIsActive(OrderedList.of(1))(state),
        task: listIsActive(TaskList)(state),
      };
      const highlight = selectionHighlight(state);
      snapshot.highlight = highlight.color;
      snapshot.highlightPresent = highlight.colors.length > 0;
      snapshot.uploadPreview = previewShown(editor);
      snapshot.focused = editor.hasFocus;
      for (const [name, mark] of Object.entries(marks))
        snapshot[name] = selection.empty
          ? !!mark.isInSet(state.sel.activeMarks)
          : !selection.ranges.some((range) =>
              canAddMarkInRange(state.doc, range.from, range.to, mark),
            );
      setFormat((previous) =>
        JSON.stringify(previous) === JSON.stringify(snapshot) ? previous : snapshot,
      );
      positionToolbar.current();
      measureCarets();
    };
    const timer = setInterval(repaint, 1000);
    // Keep remote carets out of Wordgard's document DOM: point widgets can be
    // duplicated while code-block illumination changes. React owns this layer.
    document.addEventListener("scroll", measureCarets, true);
    window.addEventListener("resize", measureCarets);
    const resize = new ResizeObserver(measureCarets);
    resize.observe(editor.contentDOM);
    const article = mount.current.closest("article");
    if (article) resize.observe(article);
    const focusout = () => {
      queueMicrotask(() => {
        if (alive && !editor.hasFocus && replica.presenceValue?.block_id === id)
          replica.publishPresence(null);
      });
    };
    /** @type {{ x: number; y: number } | null} */
    let pointerStart = null;
    /** @param {PointerEvent} event */
    const pointerdown = (event) => {
      pointerStart = { x: event.clientX, y: event.clientY };
    };
    /** @param {MouseEvent} event */
    const click = (event) => {
      const targetEl = /** @type {{ closest?: (selector: string) => Element | null } | null} */ (
        event.target
      );
      const anchor = targetEl?.closest?.("a");
      if (anchor && !anchor.closest(".wordgard-widget")) {
        const href = linkDestination(anchor.getAttribute("href"), location.href);
        if (editor.editable && wantsNewTab(event)) {
          event.preventDefault();
          if (href) openInNewTab(href);
          return;
        }
        if (!editor.editable || event.metaKey || event.ctrlKey) {
          if (!href) event.preventDefault();
          return;
        }
        event.preventDefault();
        // A chit sits just before its hidden link text: step inside the
        // link, so a link right before it isn't the one that opens.
        const position = anchor.classList.contains("wg-chit")
          ? editor.posAtDOM(anchor, 0) + 1
          : event.detail === 0
            ? editor.posAtDOM(anchor, 0)
            : editor.posAtCoords({ x: event.clientX, y: event.clientY })?.pos;
        if (position !== undefined && Number.isSafeInteger(position)) openLink(position);
        return;
      }
      if (
        targetEl?.closest?.(".wordgard-widget,button,select") ||
        event.button !== 0 ||
        event.detail > 1 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !editor.state.selection.empty ||
        (pointerStart &&
          Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) > 4)
      )
        return;
      const coords = editor.posAtCoords({ x: event.clientX, y: event.clientY });
      const thread = coords ? collab.commentAtPosition(coords.pos) : null;
      if (thread) latest.current.onRevealComment?.(thread, "passage");
    };
    // A middle click fires auxclick, not click.
    /** @param {MouseEvent} event */
    const auxclick = (event) => {
      if (!editor.editable || !wantsNewTab(event)) return;
      const targetEl = /** @type {{ closest?: (selector: string) => Element | null } | null} */ (
        event.target
      );
      const anchor = targetEl?.closest?.("a");
      if (!anchor || anchor.closest(".wordgard-widget")) return;
      event.preventDefault();
      const href = linkDestination(anchor.getAttribute("href"), location.href);
      if (href) openInNewTab(href);
    };
    // Wordgard maps composition input through incoming transactions. Holding
    // notifications while the canonical document advances would stale that view.
    editor.contentDOM.addEventListener("focusout", focusout);
    editor.contentDOM.addEventListener("pointerdown", pointerdown);
    editor.contentDOM.addEventListener("click", click);
    editor.contentDOM.addEventListener("auxclick", auxclick);
    refresh.current();
    reset((n) => n + 1);
    return () => {
      alive = false;
      uploader.destroy();
      imageUploader.current = null;
      copier.destroy();
      dataframeCopier.current = null;
      imageTarget.current = null;
      clearInterval(timer);
      if (caretFrame !== null) cancelAnimationFrame(caretFrame);
      glideCancels?.unsubscribe();
      motion?.release(id);
      glideRunner?.dispose();
      flushGlide.current = () => {};
      clearTimeout(beatTimer);
      document.removeEventListener("scroll", measureCarets, true);
      window.removeEventListener("resize", measureCarets);
      resize.disconnect();
      stop();
      stopPresence();
      collab.destroy();
      bound.destroy();
      if (replica.presenceValue?.block_id === id) replica.publishPresence(null);
      forgetEditor();
      forgetPassages();
      editor.contentDOM.removeEventListener("focusout", focusout);
      editor.contentDOM.removeEventListener("pointerdown", pointerdown);
      editor.contentDOM.removeEventListener("click", click);
      editor.contentDOM.removeEventListener("auxclick", auxclick);
      // Removing Wordgard's custom element disconnects its observer, plugins,
      // input handlers, and widgets. It has no separate destroy() method.
      editor.dom.remove();
      view.current = null;
      binding.current = null;
      collaboration.current = null;
      refresh.current = () => {};
    };
  }, [replica, id]);
  useLayoutEffect(() => flushGlide.current(), [remoteCarets]);
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    if (!editable) {
      imageUploader.current?.cancel();
      const copier = dataframeCopier.current;
      if (copier && (copier.state.name === "confirming" || copier.state.name === "copying"))
        copier.cancel();
    }
    editor.dispatch({
      effects: permissions.current.reconfigure([
        editConfig(editable && !pickingParagraph && !binding.current?.current.lossy),
        ...(pickingParagraph ? [paragraphTargets] : []),
      ]),
      annotations: remoteAnnotations(),
    });
  }, [editable, generation, pickingParagraph]);
  useEffect(() => {
    for (const button of view.current?.dom.querySelectorAll(".embed-comment") ?? [])
      button.dispatchEvent(new Event(COMMENT_ACCESS_EVENT));
  }, [editable, commentable, threads, generation]);
  useEffect(() => {
    if (view.current && !view.current.composing)
      view.current.dispatch({ annotations: remoteAnnotations() });
  }, [threads, commentTarget, commentDraft, generation]);
  // CommentPopover anchors to the draft passage's mark in its own layout
  // pass, which runs after this one in the same commit. Wordgard writes a
  // dispatch to the DOM on its next animation frame, so the mark is flushed
  // here: the composer's first frame is then beside the passage, not at the
  // block's corner. The passive effect above still dispatches if this can't.
  useLayoutEffect(() => {
    const editor = view.current;
    if (!editor || editor.composing) return;
    try {
      editor.dispatch({ annotations: remoteAnnotations() });
      editor.flush();
    } catch {
      // Inside Wordgard's own flush phase; the next frame writes the mark.
    }
  }, [commentDraft]);
  useEffect(
    () =>
      revealPassage(commentTarget, threads, (thread) =>
        collaboration.current?.revealThread(thread),
      ),
    [commentTarget, threads, generation],
  );
  useEffect(() => {
    const media = matchMedia(MOBILE_EDITOR_QUERY);
    const change = () => setMobile(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const editor = view.current,
      element = toolbar.current;
    if (!editor || !element || !toolbarHost || !toolbarUsable) {
      setFloating(null);
      setContextualToolbar(false);
      return;
    }
    /** @type {number | null} */
    let frame = null;
    let dragging = false;
    const position = () => {
      frame = null;
      // Freeze the overlay while the pointer is choosing a new range. Moving it
      // into a dock here shifts the text underneath the selection gesture.
      if (dragging) return;
      /** @type {import("./selection-toolbar.mjs").ToolbarPosition | null} */
      let next = null;
      const selection = editor.state.selection;
      // A read-only editor may not take focus; its selection lives in the DOM.
      const domSelection = document.getSelection();
      const selectedHere =
        !editable &&
        !!domSelection &&
        !domSelection.isCollapsed &&
        editor.dom.contains(domSelection.anchorNode);
      const contextual =
        !mobile &&
        !selection.empty &&
        // Images have a placement control. Other atoms keep their own actions.
        (!(selection instanceof GardSelection.Node) ||
          (editable && !!selectedImage(editor.state))) &&
        !editor.composing &&
        (editor.hasFocus ||
          selectedHere ||
          element.contains(document.activeElement) ||
          !!element.querySelector('[aria-expanded="true"]'));
      setContextualToolbar(contextual);
      if (contextual && !toolbarOpen) {
        const box = element.getBoundingClientRect(),
          code = selectedCodeBlock(editor.state),
          start = editor.coordsAtPos(selection.from),
          end = editor.coordsAtPos(selection.to);
        if (start && end)
          next = selectionToolbarPosition({
            start,
            end,
            width: box.width,
            height: box.height,
            block: code ? editor.nodeDOM(code.before)?.getBoundingClientRect() : undefined,
            viewport: visibleViewport(),
          });
      }
      setFloating((previous) =>
        previous?.left === next?.left && previous?.top === next?.top ? previous : next,
      );
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(position);
    };
    /** @param {PointerEvent} event */
    const down = (event) => {
      const targetNode = /** @type {Node | null} */ (event.target);
      if (editor.dom.contains(targetNode) && event.button === 0) {
        dragging = true;
        schedule();
      }
    };
    const up = () => {
      dragging = false;
      schedule();
    };
    positionToolbar.current = schedule;
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    /** @type {Array<[EventTarget | null | undefined, string, EventListener]>} */
    const listeners = [
      [window, "resize", schedule],
      [window, "scroll", schedule],
      [document, "focusin", schedule],
      [document, "pointerdown", /** @type {EventListener} */ (down)],
      [document, "pointerup", up],
      [document, "pointercancel", up],
      [window.visualViewport, "resize", schedule],
      [window.visualViewport, "scroll", schedule],
    ];
    listeners.forEach(([target, name, fn]) => target?.addEventListener(name, fn, true));
    schedule();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      observer.disconnect();
      listeners.forEach(([target, name, fn]) => target?.removeEventListener(name, fn, true));
      positionToolbar.current = () => {};
    };
  }, [toolbarHost, toolbarOpen, toolbarUsable, editable, generation, mobile]);
  /** @param {string} name */
  function run(name) {
    const editor = view.current;
    if (editor && name === "comment" && commentable) return comment();
    if (!editor || !editable) return;
    // With a node selected, only undo and redo apply; the toolbars disable
    // the rest, and this holds for any caller with a stale snapshot.
    if (editor.state.selection instanceof GardSelection.Node && name !== "undo" && name !== "redo")
      return;
    try {
      if (name === "link") return openLink();
      const tableCommand = TABLE_COMMANDS[name];
      if (name === "highlight") Command.dispatch(editor, toggleHighlight);
      else if (name === "table") insertTable(editor);
      else if (tableCommand) {
        if (!selectedTable(editor.state)) return;
        if (tableCommand.length === 2) Command.dispatch(editor, tableCommand[0], tableCommand[1]);
        else Command.dispatch(editor, tableCommand[0]);
      } else if (marks[name]) Command.dispatch(editor, toggleMark, marks[name]);
      else if (name === "undo" || name === "redo")
        Command.dispatch(editor, name === "undo" ? undo : redo);
      else if (["bullet", "ordered", "task"].includes(name))
        Command.dispatch(
          editor,
          toggleList,
          name === "task" ? TaskList : name === "bullet" ? BulletList : OrderedList.of(1),
        );
      else
        Command.dispatch(
          editor,
          setTextblockType,
          name === "code-block"
            ? CodeBlock
            : name.startsWith("h")
              ? Heading.of(Number(name.slice(1)))
              : Paragraph,
        );
      editor.focus();
    } catch (error) {
      report(error);
    }
  }
  // Mobile bar commands act only while this editor or its bar holds focus.
  function ownsBar() {
    const editor = view.current;
    return !!editor && (editor.hasFocus || !!mobileBar.current?.contains(document.activeElement));
  }
  function chooseImage() {
    const editor = view.current;
    if (!editor || !editable || imageStatus?.pending || !binding.current) return;
    try {
      imageTarget.current = captureImageInsertion(
        uploadReplica,
        id,
        editor,
        binding.current.current.map,
      );
      imageInput.current?.click();
    } catch (error) {
      setImageStatus({ pending: false, message: errorMessage(error), retryable: false });
    }
  }
  /** @param {import("react").KeyboardEvent<HTMLDivElement>} event */
  function toolbarKeys(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      view.current?.focus();
      return;
    }
    const targetEl = /** @type {HTMLElement | null} */ (event.target);
    if (
      !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) ||
      targetEl?.tagName === "SELECT"
    )
      return;
    const controls = /** @type {HTMLElement[]} */ ([
      ...event.currentTarget.querySelectorAll("button:not(:disabled),select:not(:disabled)"),
    ]);
    const index = targetEl ? controls.indexOf(targetEl) : -1;
    if (!controls.length) return;
    event.preventDefault();
    controls[
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? controls.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + controls.length) % controls.length
    ].focus();
  }
  const imageAlignmentControl = (
    <select
      className={mobile ? "mobile-bar-style" : "toolbar-select"}
      aria-label="Image alignment"
      title="Image alignment"
      value={format?.imageAlign ?? "inline"}
      onChange={(event) => {
        const editor = view.current;
        const selection = editor && selectedImage(editor.state);
        if (!editor?.editable || !selection || !selection.node.isLeaf) return;
        const align = event.target.value;
        const currentParam = /** @type {Record<string, unknown>} */ (selection.node.param);
        const attrs = { ...currentParam };
        if (align === "inline") delete attrs.align;
        else attrs.align = align;
        const node = PagesImage.of(attrs, selection.node.marks);
        editor.dispatch({
          changes: { from: selection.from, to: selection.to, insert: [node] },
          selection: GardSelection.node(selection.from, node),
          userEvent: "input.align",
          annotations: history.isolate.of(true),
        });
        editor.focus();
      }}
    >
      <option value="inline">Inline</option>
      {ALIGNMENTS.map((align) => (
        <option key={align} value={align}>
          Align {align}
        </option>
      ))}
    </select>
  );
  const insertImageButton = (
    <button
      className="toolbar-button"
      aria-label="Insert image"
      title="Insert image"
      disabled={!editable || imageStatus?.pending}
      onPointerDown={(event) => event.preventDefault()}
      onClick={chooseImage}
    >
      <ImagePlus size={18} aria-hidden="true" />
    </button>
  );
  /** @param {ToolbarControl} control */
  function formatButton([name, label, Icon]) {
    const action = actions.has(name);
    return (
      <button
        key={name}
        className={`toolbar-button${format?.[name] && !action ? " is-active" : ""}`}
        aria-label={label}
        title={label}
        aria-pressed={action ? undefined : !!format?.[name]}
        disabled={!(editable || (name === "comment" && commentable)) || (action && !format?.[name])}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => run(name)}
      >
        <Icon size={18} aria-hidden="true" />
      </button>
    );
  }
  const mobileFormat = /** @type {import("./MobileBar.jsx").MobileFormatState | null} */ (
    /** @type {unknown} */ (format)
  );
  return (
    <div
      className="rich-editor wordgard-editor"
      onClickCapture={pickingParagraph ? pickParagraph : undefined}
      onKeyDownCapture={pickingParagraph ? pickParagraph : undefined}
    >
      {toolbarHost &&
        createPortal(
          <div
            ref={toolbar}
            className={`rich-toolbar ${toolbarOpen ? "is-pinned" : "is-contextual"}${floating ? " is-floating" : ""}`}
            hidden={!toolbarUsable || (!toolbarOpen && !contextualToolbar)}
            style={floating || undefined}
            role="toolbar"
            aria-label={
              format?.atom === "dataframe"
                ? "Table actions"
                : format?.atom === "chart"
                  ? "Chart actions"
                  : format?.image
                    ? "Image actions"
                    : format?.nodeSelected
                      ? "Block actions"
                      : format?.codeBlock
                        ? "Code block actions"
                        : "Text formatting"
            }
            // A press on the bar itself, between its controls, would start a
            // native selection behind it and take focus from the editor.
            onPointerDown={(event) => {
              const targetEl =
                /** @type {{ closest?: (selector: string) => Element | null } | null} */ (
                  event.target
                );
              if (!targetEl?.closest?.("button,select,input,[role='menu']")) event.preventDefault();
            }}
            onKeyDown={toolbarKeys}
          >
            {toolbarOpen &&
              historyControls.map(([name, label, Icon]) => (
                <button
                  key={name}
                  className="toolbar-button"
                  aria-label={label}
                  title={label}
                  disabled={!editable || !format?.[name]}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => run(name)}
                >
                  <Icon size={18} aria-hidden="true" />
                </button>
              ))}
            {toolbarOpen && <span className="toolbar-separator" role="separator" />}
            {!editable ? (
              formatButton(commentControl)
            ) : format?.atom || format?.nodeSelected ? (
              // A selected node: text style, marks, lists and the table menu
              // don't apply to it. Insert image (it inserts after the node)
              // and Comment still do.
              <>
                <span className="image-selection-label">
                  {format.atom === "dataframe"
                    ? "Table"
                    : format.atom === "chart"
                      ? "Chart"
                      : format.atom === "image"
                        ? "Image"
                        : "Block"}
                </span>
                {format.image && imageAlignmentControl}
                {toolbarOpen && insertImageButton}
                {formatButton(commentControl)}
              </>
            ) : (
              <>
                <select
                  className="toolbar-select"
                  aria-label="Text style"
                  disabled={!editable || format?.table}
                  value={format?.style ?? "p"}
                  onChange={(event) =>
                    run(event.target.value === "code" ? "code-block" : event.target.value)
                  }
                >
                  {styles.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                <span className="toolbar-separator" role="separator" />
                {/* In a code block the text style and Comment are what apply. */}
                {!format?.codeBlock &&
                  markControls.map((control) => (
                    <Fragment key={control[0]}>
                      {formatButton(control)}
                      {control[0] === "code" && (
                        <HighlightMenu
                          editor={view.current}
                          current={format?.highlight ?? null}
                          present={!!format?.highlightPresent}
                          editable={editable}
                          onError={report}
                        />
                      )}
                    </Fragment>
                  ))}
                {toolbarOpen && listControls.map(formatButton)}
                {(toolbarOpen || format?.table) && (
                  <>
                    <span className="toolbar-separator" role="separator" />
                    <TableMenu
                      editor={view.current}
                      inTable={!!format?.table}
                      editable={editable}
                      onError={report}
                    />
                  </>
                )}
                {toolbarOpen && insertImageButton}
                {formatButton(commentControl)}
              </>
            )}
          </div>,
          toolbarHost,
        )}
      <input
        ref={imageInput}
        type="file"
        accept={`${IMAGE_ACCEPT},${DATASET_ACCEPT}`}
        aria-label="Choose image"
        hidden
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []),
            target = imageTarget.current;
          event.target.value = "";
          imageTarget.current = null;
          if (files.length && target) imageUploader.current?.start(files, target);
        }}
      />
      {imageStatus && !(imageStatus.pending && format?.uploadPreview) && (
        <div className="image-upload-status" role="status" aria-live="polite">
          <span>{imageStatus.message}</span>
          {imageStatus.retryable && editable && (
            <button type="button" onClick={() => imageUploader.current?.retry()}>
              Retry
            </button>
          )}
          <button type="button" onClick={() => imageUploader.current?.cancel()}>
            {imageStatus.pending ? "Cancel" : "Dismiss"}
          </button>
        </div>
      )}
      {copyStatus && (
        <div className="image-upload-status" role="status" aria-live="polite">
          <span>{copyStatus.message}</span>
          {copyStatus.confirming && (
            <>
              <button
                type="button"
                onClick={(event) => answerCopy(event, (copier) => copier.confirm(copyStatus.token))}
              >
                Bring data
              </button>
              <button
                type="button"
                onClick={(event) => answerCopy(event, (copier) => copier.decline(copyStatus.token))}
              >
                Paste titles only
              </button>
            </>
          )}
          <button type="button" onClick={() => dataframeCopier.current?.cancel()}>
            {copyStatus.pending ? "Cancel" : "Dismiss"}
          </button>
        </div>
      )}
      {mobile && editable && !pickingParagraph && (format?.focused || barFocus) && (
        <MobileBar
          imageAlignmentControl={imageAlignmentControl}
          barRef={mobileBar}
          format={mobileFormat}
          editable={editable}
          styles={styles}
          editorDom={view.current?.dom}
          onRun={(name) => ownsBar() && run(name)}
          onStyle={(value) => ownsBar() && run(value === "code" ? "code-block" : value)}
          onImage={() => ownsBar() && chooseImage()}
          onComment={() => ownsBar() && commentHere()}
          onFocusChange={setBarFocus}
        />
      )}
      <div ref={mount} />
      <div ref={caretLayer} className="wordgard-caret-layer" aria-hidden="true">
        {glide.enabled && <div ref={ghostLayer} className="agent-caret-ghosts" />}
        {remoteCarets.map((peer) => {
          /** @type {CustomStyle | undefined} */
          const color = peer.color
            ? {
                "--peer-color": peer.color.background,
                "--peer-foreground": peer.color.foreground,
              }
            : undefined;
          if (peer.type === "bar") {
            /** @type {CustomStyle} */
            const barStyle = { ...color, left: peer.left, top: peer.top, height: peer.height };
            return (
              <span
                key={peer.session}
                className="agent-reading"
                title={peer.title}
                style={barStyle}
              >
                {peer.label && <span>{peer.label}</span>}
              </span>
            );
          }
          if (peer.type === "dot") {
            /** @type {CustomStyle} */
            const dotStyle = { ...color, left: peer.left, top: peer.top };
            return (
              <span
                key={peer.session}
                className={`agent-dot${peer.idle ? " is-idle" : ""}`}
                title={peer.title}
                style={dotStyle}
              >
                {!peer.idle && (
                  <span>
                    {peer.displayName}
                    {peer.tag && <em>{peer.tag}</em>}
                    {peer.message && <small>{peer.message}</small>}
                  </span>
                )}
              </span>
            );
          }
          /** @type {CustomStyle} */
          const caretStyle = { ...color, left: peer.left, top: peer.top, height: peer.height };
          return (
            <span
              key={peer.session}
              className={`peer-caret${peer.idle ? " is-idle" : ""}`}
              data-label-side={peer.labelOnLeft ? "left" : "right"}
              {...(glide.enabled && peer.tag === "agent" && { "data-glide": peer.session })}
              title={peer.title}
              style={caretStyle}
            >
              {!peer.idle && (
                <span style={{ maxWidth: peer.labelWidth }}>
                  {peer.displayName}
                  {peer.tag && <em>{peer.tag}</em>}
                  {peer.message && <small>{peer.message}</small>}
                </span>
              )}
            </span>
          );
        })}
      </div>
      {link && view.current && (
        <LinkPopover
          getAnchorRect={() => view.current && linkAnchorRect(view.current, link.from)}
          target={link}
          editable={editable}
          editing={editingLink}
          onEdit={() => setEditingLink(true)}
          onChange={changeLink}
          onClose={(focus) => {
            setLink(null);
            pendingLink.current = null;
            if (focus) view.current?.focus();
          }}
        />
      )}
    </div>
  );
}
