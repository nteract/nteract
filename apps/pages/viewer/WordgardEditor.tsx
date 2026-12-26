import { editorErrorMessage, exceptionMessage } from "./error-message.ts";
import "./formatting-toolbar.css";
// Native transaction/selection approach adapted from rgbkrk/wordgard-automerge
// c9c6ea8 (BSD-3-Clause). See WORDGARD-NOTICE for attribution.
import {
  activeInlineMathTarget,
  closeMathEditor,
  commitMathEditor,
  focusInlineMathInput,
  mathEditorField,
  mathInputRule,
  tripleDollarInputRule,
  wordgardMathEditing,
  type ActiveMathEditorState,
} from "./wordgard-math.ts";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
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
import {
  insertTable,
  pasteWholeTables,
  tablePresentation,
  tableKeys,
  selectedTable,
} from "./wordgard-tables.ts";
import { closeExpandedTable, expandedTable, tableMaximization } from "./wordgard-table-maximize.ts";

// The table actions, by their TABLE_ACTIONS name (format-commands.ts).

const TABLE_COMMANDS: Record<
  string,
  | [import("wordgard/command").Command<"before" | "after">, "before" | "after"]
  | [import("wordgard/command").Command<null>]
> = {
  "row-after": [addRow, "after"],
  "row-before": [addRow, "before"],
  "column-after": [addColumn, "after"],
  "column-before": [addColumn, "before"],
  "row-delete": [deleteRow],
  "column-delete": [deleteColumn],
};
import { CODE_LANGUAGES, codeHighlighting } from "./code-highlight.ts";
import { validAlignment, ALIGNMENTS } from "../model/node-registry.ts";
import { MobileBar } from "./MobileBar.tsx";
import { paragraphTargets, registerMobilePassages } from "./mobile-passage.ts";
import { MOBILE_COMMENT_LABELS, mobileCommentScope } from "./mobile-comment.ts";
import { pageScroller, scrollPageBy } from "./page-scroller.ts";
import { caretCovered, MOBILE_EDITOR_QUERY } from "./visual-viewport.ts";
import {
  resolveUploadPreview,
  setUploadPreview,
  uploadPreview,
  uploadPreviews,
} from "./upload-preview.ts";
import { HighlightMenu } from "./HighlightMenu.tsx";
import { ToolbarMenu } from "./ToolbarMenu.tsx";
import { FormatGrid } from "./FormatGrid.tsx";
import {
  HISTORY_COMMANDS,
  LIST_COMMANDS,
  MARK_COMMANDS,
  SELECTION_COMMANDS,
  STYLE_LABELS,
  TEXT_STYLES,
  commandEnabled,
  insertCommands,
  type FormatCommand,
} from "./format-commands.ts";
import { monotonicNow } from "./monotonic.ts";
import type { ColorState, PickColor } from "./ColorPalette.tsx";
import {
  selectionHighlight,
  toggleHighlight,
  selectionTextColor,
  setHighlight,
  clearHighlight,
  setTextColor,
  clearTextColor,
} from "./highlight.ts";
import { PROSE_ENTRY_ATTRIBUTES } from "./prose-entry.ts";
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
import { ALargeSmall, ChevronDown, MessageSquarePlus, Plus } from "lucide-react";
import {
  commitEditorTransactions,
  createWordgardBinding,
  wordgardCodeNewlines,
  wordgardForeignMarks,
  insertPlainLineBreak,
  wordgardHistory,
  wordgardListJoins,
  wordgardListStarts,
} from "./wordgard-binding.ts";
import {
  PagesDataframe,
  PagesImage,
  PagesLiveTable,
  PagesView,
  PagesLink,
  TaskList,
  elements,
  pastedPageHTML,
} from "./wordgard-model.ts";
import { ChangeSet } from "wordgard/doc";
import { readLiveTableNode } from "../shared/live-tables.ts";
import { createLiveTable } from "./live-table-create.ts";
import { wordgardViews } from "./wordgard-views.ts";
import { wordgardLiveTables, type LiveTableSession } from "./wordgard-live-tables.ts";
import { viewHeights } from "./view-heights.ts";
import { sourcesAnswer$ } from "./page-source-store.ts";
import { DATASET_ACCEPT } from "../shared/dataset-assets.ts";
import { markdownShortcuts } from "./wordgard-shortcuts.ts";
import { displaySymbols } from "./wordgard-symbols.ts";
import {
  adjacentBlockEditor,
  clickBelowFinalBlock,
  exitBlock,
  leaveFinalBlock,
  stepAcrossBlock,
} from "./wordgard-leave-block.ts";
import { codeIndentation, selectedCodeBlock } from "./wordgard-code-indent.ts";
import { keySelection } from "./wordgard-key-selection.ts";
import { codeBrackets } from "./wordgard-code-brackets.ts";
import { codeComments } from "./wordgard-code-comments.ts";
import { codeWords } from "./wordgard-code-words.ts";
import { dispatchPeerChange } from "./wordgard-peer-change.ts";
import {
  createWordgardCollaboration,
  publishWordgardSelection,
  wordgardCommentSelection,
} from "./wordgard-collaboration.ts";
import { wordgardWidgets, wordgardCodeLanguages } from "./wordgard-widgets.ts";
import { wordgardDataframes } from "./wordgard-dataframes.ts";
import { storedBinding } from "./dataframe-binding.ts";
import { COMMENT_ACCESS_EVENT } from "./embed-discussion.ts";
import { wordgardImages } from "./wordgard-images.ts";
import { pageNodes } from "./wordgard-page-config.ts";
import {
  sameToolbarPlacement,
  selectionToolbarPlacement,
  visibleViewport,
} from "./selection-toolbar.ts";
import { linkDestination, openInNewTab, wantsNewTab } from "./link-destination.ts";
import { pagesLinkShape } from "./page-link-shape.ts";
import { linkAnchorRect, pageChits } from "./page-chits.ts";
import { registerEditor } from "./editor-focus.ts";
import { CurrentProject } from "./current-page.ts";
import { LinkPopover } from "./LinkPopover.tsx";
import { MathPopover } from "./MathPopover.tsx";
import { collapseAtomOnLeave, selectedAtom, selectedImage } from "./image-selection.ts";
import { bareLinkPaste } from "./bare-links.ts";
import {
  IMAGE_ACCEPT,
  captureImageInsertion,
  createImageUploader,
  uploadFiles,
  resolveImageInsertion,
} from "./image-upload.ts";
import {
  COPYING,
  createDataframeCopier,
  landHeldPaste,
  pastedSlice,
  readsPastedHTML,
} from "./dataframe-copy.ts";
import { markCopiedHTML } from "./copy-registry.ts";
import { caretGlideFor, createGlideRunner, mediaMatches$ } from "./caret-glide.ts";
import { glideSettings } from "./feature-flags.ts";
import { passageReveal } from "./comment-reveal.ts";

export type CustomStyle = import("react").CSSProperties &
  Record<string, string | number | undefined>;
export type LinkAttrs = { href: string; title?: string | null };
export type PendingLinkState = {
  first: A.Cursor;
  last: A.Cursor;
  width: number;
  object: string;
  attrs: LinkAttrs;
  existing: boolean;
};
export type ActiveLinkState = { from: number; to: number; attrs: LinkAttrs };
export type ImageUploadStatus = {
  pending: boolean;
  message?: string;
  retryable?: boolean;
  target?: unknown;
  preview?: string | null;
  name?: string;
};
export type CopyStatusState =
  | { confirming: true; token: number; pending: true; message: string | null }
  | { confirming?: false; pending: boolean; message: string };
export type EditorFormatSnapshot = ColorState & {
  image: boolean;
  imageAlign: string;
  atom: "dataframe" | "chart" | "image" | null;
  table: boolean;
  expandedTable: boolean;
  codeBlock: boolean;
  nodeSelected: boolean;
  style: string;
  undo: boolean;
  redo: boolean;
  comment: boolean;
  commentScope: import("./mobile-comment.ts").MobileCommentScope;
  link: boolean;
  bullet: boolean;
  ordered: boolean;
  task: boolean;
  uploadPreview?: boolean;
  focused?: boolean;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  [key: string]: unknown;
};
export type RemoteCaretDisplay = {
  session: string;
  type?: "bar" | "dot" | "caret" | string;
  color?: { background?: string; foreground?: string } | null;
  title?: string;
  label?: string;
  idle?: boolean;
  displayName?: string;
  tag?: string;
  message?: string;
  anchor?: string;
  left: number;
  top: number;
  height?: number;
  labelOnLeft?: boolean;
  labelWidth?: number;
};
export type WordgardReplica = {
  localPage?: import("./local-catalog.ts").LocalCatalogRecord | null;
  phase$?: { state$: import("rxjs").Observable<unknown> };
  hidden?: boolean;
  authRequired?: boolean;
  accessDenied?: boolean;
  accessReloadRequired?: boolean;
  connection?: { view_snapshots?: import("../shared/view-snapshot.ts").ViewSnapshots };
  doc: import("../types/pages.d.ts").PageDoc;
  canWrite?: boolean;
  canEdit?: boolean;
  sources?: {
    state$?: {
      state$: import("rxjs").Observable<import("./page-source-store.ts").SourcesDocLookupState>;
    };
  } | null;
  viewState?: {
    doc$: import("rxjs").Observable<
      import("../shared/view-state.ts").ViewStateDocShape | undefined
    >;
    demand: () => () => void;
  } | null;
  saveViewState?: (
    request: import("../shared/view-state.ts").StatePatchRequest,
    options?: { keepalive?: boolean },
  ) => Promise<import("./view-state-bridge.ts").SavePatchOutcome>;
  sync$?: {
    state$: import("rxjs").Observable<{ link?: string } | null | undefined>;
  } | null;
  pageSources?: import("./page-source-store.ts").PageSourceStore | null;
  views?: import("./wordgard-views.ts").ViewReplicasLike | null;
  tables?: LiveTableSession["tables"] | null;
  changeTable?: LiveTableSession["changeTable"];
  subscribe?: LiveTableSession["subscribe"];
  identity?: { principal?: string | null } | null;
  presenceValue?: { block_id?: string } | null;
  publishPresence: (
    value: import("./wordgard-collaboration.ts").PeerSelectionPayload | null,
  ) => void;
  watchPresence: (fn: () => void) => () => void;
  change: import("./wordgard-binding.ts").BindingReplica["change"];
  observeChange: import("./wordgard-binding.ts").BindingReplica["observeChange"];
  pageId: string;
};
export type WordgardEditorProps = {
  replica: WordgardReplica;
  id: string;
  editable: boolean;
  commentable?: boolean;
  pickingParagraph?: boolean;
  toolbarHost?: Element | DocumentFragment | null;
  toolbarOpen?: boolean;
  threads?: readonly import("./wordgard-collaboration.ts").CommentThreadLike[];
  commentTarget?: import("./comment-reveal.ts").RevealTarget | null;
  commentDraft?: { target?: import("./wordgard-collaboration.ts").CommentAnchor | null } | null;
  onError: (message: string) => void;
  onComment?: (
    selected: NonNullable<ReturnType<typeof wordgardCommentSelection>>,
    fromPicker?: boolean,
  ) => void;
  onRevealComment?: (thread: string, source: string) => void;
  onGoTo?: () => void;
  onActivate?: () => void;
  onSelection?: (selected: unknown) => void;
};
export type EmbedComments = import("./embed-discussion.ts").EmbedComments;
export type WordgardBindingEvent = import("./wordgard-binding.ts").BindingChangeEvent;

// The desktop Format menu's rows under the text styles (FormatGrid.tsx).
// Bold, Italic, Link and the colors stay on the bar beside it.
const FORMAT_ROWS = [
  { label: "Format", commands: MARK_COMMANDS },
  { label: "Lists", commands: LIST_COMMANDS },
];
// The plus marks an action that adds a comment. The header's Comments button,
// which shows the comments, keeps the plain bubble.

const commentControl: FormatCommand = ["comment", "Comment on selection", MessageSquarePlus];
// Link and Comment act on a selection; they aren't toggles.
const actions = new Set(["link", "comment"]);

const marks: Record<string, import("wordgard/doc").Mark> = {
  bold: Strong,
  italic: Emphasis,
  strike: Strikethrough,
  code: Code,
};
// One rule for every block's editor, so a linked thread's passage comes
// into view once per visit (comment-reveal.ts).
const revealPassage = passageReveal();
const remoteAnnotations = () => [Transaction.remote.of(true), Transaction.addToHistory.of(false)];

const editConfig = (editable: boolean) => [
  GardState.readOnly.of(!editable),
  Wordgard.editable.of(editable),
  codeBlockLanguage(),
  ...(editable ? wordgardCodeLanguages(CODE_LANGUAGES) : []),
];

// A pending upload is on screen when the editor draws its inline preview.
// The preview clears itself when its insertion point is deleted; the status
// row, with Cancel, then shows again.

const previewShown = (editor: import("wordgard/editor").Wordgard | null | undefined): boolean =>
  !!editor?.state.field(uploadPreview, false);

/** Wordgard's text-formatting keys: marks and Ctrl-Shift-0..6 headings. */
const NODE_TEXT_KEYS = [
  "Mod-b",
  "Mod-i",
  "Mod-u",
  "Mod-`",
  ...Array.from({ length: 7 }, (_, level) => `Ctrl-Shift-${level}`),
];

/** How long after a press on the phone bar its click still counts as the
 * editor's. A tap is over well inside this. */
const BAR_PRESS_MS = 1000;

export function WordgardEditor(props: WordgardEditorProps) {
  const {
    replica,
    id,
    editable,
    // A commenter's read-only block still offers Comment on a selection.
    commentable = editable,
    pickingParagraph = false,
    toolbarHost,
    toolbarOpen: pinned = false,
    threads,
    commentTarget,
    commentDraft,
  } = props;
  // The toolbar shows for an editor, or with only Comment for a commenter.
  const toolbarUsable = editable || commentable;
  const latest = useRef(props);
  latest.current = props;
  // The Project whose content this is, if it is one (current-page.ts).

  const currentProject: import("react").RefObject<string | null> = useRef(null);
  currentProject.current = useContext(CurrentProject);

  const mount: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const caretLayer: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const ghostLayer: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const view: import("react").RefObject<import("wordgard/editor").Wordgard | null> = useRef(null);

  const binding: import("react").RefObject<ReturnType<typeof createWordgardBinding> | null> =
    useRef(null);

  const collaboration: import("react").RefObject<ReturnType<
    typeof createWordgardCollaboration
  > | null> = useRef(null);

  const toolbar: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const imageInput: import("react").RefObject<HTMLInputElement | null> = useRef(null);

  const imageUploader: import("react").RefObject<ReturnType<typeof createImageUploader> | null> =
    useRef(null);

  const dataframeCopier: import("react").RefObject<ReturnType<
    typeof createDataframeCopier
  > | null> = useRef(null);

  const imageTarget: import("react").RefObject<ReturnType<typeof captureImageInsertion> | null> =
    useRef(null);
  const permissions = useRef(GardState.Compartment.define());
  const [format, setFormat] = useState(null as EditorFormatSnapshot | null);
  const [placement, setPlacement] = useState<import("./selection-toolbar.ts").ToolbarPlacement>({
    state: "idle",
  });
  const [remoteCarets, setRemoteCarets] = useState([] as RemoteCaretDisplay[]);
  const [link, setLink] = useState(null as ActiveLinkState | null);
  const [editingLink, setEditingLink] = useState(false);
  const [mathEdit, setMathEdit] = useState(null as ActiveMathEditorState | null);
  const [imageStatus, setImageStatus] = useState(null as ImageUploadStatus | null);
  const [copyStatus, setCopyStatus] = useState(null as CopyStatusState | null);
  const [mobile, setMobile] = useState(() => matchMedia(MOBILE_EDITOR_QUERY).matches);
  // While the table fills the window, keep cell actions in its header.
  // Phones already have the bottom bar. Leave the Page pin setting alone.
  const toolbarOpen = format?.expandedTable ? editable && !mobile : pinned;
  const [barFocus, setBarFocus] = useState(false);

  const mobileBar: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  // When a press on the bar last began with this editor focused.
  const barPressed = useRef(-Infinity);
  // Agent caret glide is an experiment; with it off the caret layer is unchanged.
  const glide = glideSettings();
  const flushGlide = useRef(() => {});
  const [generation, reset] = useState(0);

  const pendingLink: import("react").RefObject<PendingLinkState | null> = useRef(null);
  const refresh = useRef(() => {});
  const positionToolbar = useRef(() => {});

  const creatingTable = useRef(false);
  const report = (error: unknown) => latest.current.onError(exceptionMessage(error));
  // Answer a held paste's question for the token it was shown with. The
  // answer buttons go away with the question; if one of them still has
  // focus then, focus returns to the editor, so typing continues after the
  // paste. Focus the person moved elsewhere stays there.

  function answerCopy(
    event: import("react").MouseEvent<HTMLButtonElement>,
    answer: (copier: ReturnType<typeof createDataframeCopier>) => unknown,
  ) {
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
    closeExpandedTable(editor);
    latest.current.onComment?.(selected);
    return true;
  }
  // Add Comment always starts a new thread; the separate chart count opens
  // an existing discussion. Both use the same node's native comment anchors.

  function embedComments(type: unknown): EmbedComments {
    const allowed = () => !!(latest.current.commentable ?? latest.current.editable);
    return {
      allowed,
      count(dom) {
        const editor = view.current;
        const node = dom as Node | null | undefined;
        if (!editor || !node || !editor.dom.contains(node)) return 0;
        return collaboration.current?.commentsAtPosition(editor.posAtDOM(node, 0)).length ?? 0;
      },
      show(dom) {
        const editor = view.current;
        const node = dom as Node | null | undefined;
        if (!editor || !node || !editor.dom.contains(node) || !allowed()) return;
        const thread = collaboration.current?.commentAtPosition(editor.posAtDOM(node, 0));
        if (thread) latest.current.onRevealComment?.(thread, "passage");
      },
      open(dom) {
        const editor = view.current;
        const node = dom as Node | null | undefined;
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
  // The phone bar's Comment and the desktop pinned bar's: the selection, or
  // else the caret's whole paragraph.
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

  function pickParagraph(event: import("react").SyntheticEvent<HTMLDivElement>) {
    if (event.type === "keydown") {
      if (!("key" in event) || (event.key !== "Enter" && event.key !== " ")) return;
    }
    const targetEl = event.target as { closest?: (selector: string) => Element | null } | null;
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
    if (selected) {
      closeExpandedTable(editor);
      latest.current.onComment?.(selected, true);
    }
  }

  function openLink(position?: number) {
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

    let attrs: LinkAttrs = { href: "", title: null };
    if (existing) {
      try {
        attrs = JSON.parse(existing.value as string);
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

  function changeLink(href: string | null): boolean {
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
    const collab = createWordgardCollaboration({
      replica,
      id,
      getEditor: () => editor,
      getCurrent: () => bound.current,
      getThreads: () => latest.current.threads ?? [],
      getTarget: () => latest.current.commentTarget,
      getDraft: () => latest.current.commentDraft,
    });
    collaboration.current = collab;

    const acceptImages = (files: File[], position?: number) => {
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
        const target = captureImageInsertion(replica, id, editor, bound.current.map, position);
        imageUploader.current?.start(files, target);
      } catch (error) {
        setImageStatus({ pending: false, message: editorErrorMessage(error), retryable: false });
      }
      return true;
    };
    // A paste or drop holding tables from another Page waits while their
    // data copies to this Page (dataframe-copy.ts). Anything else, or a
    // paste while one is copying, takes the editor's own path, where such a
    // table lands as its title.
    // A paste replaces the selection (`from` to `to`); a drop lands at one
    // point. `at` is where Wordgard reads the paste's context: in a code
    // block, or for paste-as-plain-text, it reads text and this stays out.

    const acceptDataframes = (
      transfer: DataTransfer | null,
      {
        from,
        to = from,
        at = from,
        plain = false,
      }: { from: number; to?: number; at?: number; plain?: boolean },
    ) => {
      if (!transfer || !latest.current.editable || replica.canWrite === false) return false;
      if (!readsPastedHTML(editor.state, transfer, { at, plain })) return false;

      const capture = (position: number) =>
        captureImageInsertion(replica, id, editor, bound.current.map, position);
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
        tripleDollarInputRule,
        mathInputRule,
        ...wordgardMathEditing(),
        markdownShortcuts(),
        tables({ cellContent: "inline", cellSpanning: false }),
        tableMaximization,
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
        // Every table draws its pinned asset (dataframe-binding.ts); a
        // source binding draws through the Page's source store.
        wordgardDataframes({
          pageId: replica.doc.page_id,
          sources: replica.pageSources ?? null,
          binding: storedBinding,
        }),
        // Every live table draws its grid from its own document, which the
        // person edits in place.
        wordgardLiveTables({
          pageId: replica.doc.page_id ?? null,
          session: replica.tables && replica.changeTable ? (replica as LiveTableSession) : null,
          opens: true,
        }),
        // Every view node draws its chart from the Page's view and source
        // documents; the chart chunk loads near the viewport. Each embed
        // reserves the height this browser last drew its chart at, for this
        // account and Page.
        wordgardViews({
          session: replica,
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
        wordgardListJoins,
        codeHighlighting,
        displaySymbols,
        uploadPreviews,
        undoHistory.extension,
        // A block decode couldn't draw as stored opens read-only.
        permissions.current.of(editConfig(latest.current.editable && !bound.current.lossy)),
        Wordgard.clipboardInputHTMLFilter.of((html) => pastedPageHTML(html, replica.doc.page_id)),
        // A copy or cut holding this Page's tables is recorded, and the
        // clipboard says so, so a paste into another Page can bring their
        // data (copy-registry.ts).
        Wordgard.clipboardOutputHTMLFilter.of((html) =>
          markCopiedHTML(html, replica.doc.page_id ?? "", { title: replica.doc.title }),
        ),
        // A pasted URL becomes a bare link.
        bareLinkPaste(),
        pasteWholeTables,
        Wordgard.domEventObserver("focusout", (event, wg) => {
          collapseAtomOnLeave(wg, event);
        }),
        Wordgard.domEventHandler(
          "paste",
          (event) =>
            acceptImages(uploadFiles(event.clipboardData)) ||
            acceptDataframes(event.clipboardData, {
              from: editor.state.selection.from,
              to: editor.state.selection.to,
              plain:
                (editor as typeof editor & { inputState?: { shiftKey?: boolean } }).inputState
                  ?.shiftKey === true,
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
        keySelection,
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
        KeyBinding.of({
          key: "ArrowUp",
          run: (wg) =>
            stepAcrossBlock(wg, "up", (step) => adjacentBlockEditor(wg.contentDOM, step)),
          allowDefault: true,
        }),
        KeyBinding.of({
          key: "ArrowLeft",
          run: (wg) =>
            stepAcrossBlock(wg, "left", (step) => adjacentBlockEditor(wg.contentDOM, step)),
          allowDefault: true,
        }),
        KeyBinding.of({
          key: "ArrowRight",
          run: (wg) =>
            stepAcrossBlock(wg, "right", (step) => adjacentBlockEditor(wg.contentDOM, step)),
          allowDefault: true,
        }),
        KeyBinding.of({
          key: "ArrowDown",
          run: (wg) =>
            stepAcrossBlock(wg, "down", (step) => adjacentBlockEditor(wg.contentDOM, step)) ||
            leaveFinalBlock(wg),
          allowDefault: true,
        }),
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
          // The phone's scroll box starts under the header and ends at the
          // keyboard, so only what overlaps the box covers it.
          const box = pageScroller()?.getBoundingClientRect();
          if (box)
            return {
              top: Math.max(0, covered - box.top),
              bottom: bar ? Math.max(0, box.bottom - bar.top) : 0,
            };
          const viewport = window.visualViewport;
          const bottomEdge = viewport ? viewport.offsetTop + viewport.height : innerHeight;
          return {
            top: Math.max(0, covered - (viewport?.offsetTop ?? 0)),
            bottom: bar ? Math.max(0, bottomEdge - bar.top) : 0,
          };
        }),
        // On phones, scroll the caret between the header and the bar here
        // first, against the visual viewport; Wordgard's own pass then finds
        // it in view and only handles horizontal scrolling.
        Wordgard.scrollHandler.of((wg, target) => {
          const scrollTarget = target as typeof target & {
            assoc: 1 | -1 | undefined;
            spec: import("wordgard/editor").Wordgard.ScrollSpec;
          };
          const scrollView = wg as typeof wg & {
            getScrollMargins: () => { top: number; bottom: number };
          };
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
          const box = pageScroller()?.getBoundingClientRect();
          const visibleTop = (box ? box.top : (viewport?.offsetTop ?? 0)) + margins.top;
          const visibleBottom =
            (box ? box.bottom : viewport ? viewport.offsetTop + viewport.height : innerHeight) -
            margins.bottom;
          const top = Math.min(start.top, end.top),
            bottom = Math.max(start.bottom, end.bottom),
            margin = scrollTarget.spec.yMargin ?? 5;
          if (top < visibleTop) scrollPageBy(top - visibleTop - margin);
          else if (bottom > visibleBottom) scrollPageBy(bottom - visibleBottom + margin);
          return false;
        }),
        Wordgard.exceptionSink.of(report),
        Wordgard.transactionListener.of((transactions) => {
          if (!alive) return;
          writing = true;
          try {
            commitEditorTransactions(editor, bound, transactions, {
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
        Decoration.Point.source.of(() => collab.cellComments()),
      ],
    });
    view.current = editor;
    // A card or menu that closes gives focus back here (editor-focus.ts).
    const forgetEditor = registerEditor(editor);
    const forgetPassages = registerMobilePassages(editor, replica, id, () => bound.current.map);
    setImageStatus(null);
    imageTarget.current = null;
    const uploader = createImageUploader({
      replica,
      getEditor: () => editor,
      getMap: () => bound.current.map,
      isCurrent: () =>
        alive &&
        view.current === editor &&
        binding.current === bound &&
        latest.current.replica === replica &&
        latest.current.id === id &&
        latest.current.editable,
      onState: (state: ImageUploadStatus | null) => {
        setImageStatus(state);
        if (view.current !== editor) return;
        // Draw the pending upload inline where the image will land. If the
        // insertion point can't be resolved, the status row stays as the fallback.

        let preview: import("./upload-preview.ts").UploadPreviewInput | null = null;
        if (state?.pending && state.target) {
          const target = state.target as import("./image-upload.ts").ImageInsertionTarget;
          preview = {
            // The binding updates its map before the editor sees a change.
            resolve: () => resolveImageInsertion(replica, target, bound.current.map),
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

    let detached: Document | null = null;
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
          target: target as import("./dataframe-copy.ts").HeldPasteTarget,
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

    let caretFrame: number | null = null;

    let beatTimer: ReturnType<typeof setTimeout> | undefined;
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

    let measuredCarets: RemoteCaretDisplay[] | null = null;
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
        // The fixed table can extend well outside the inline text column.
        // Only paint peers editing visible cells in this table over it.
        const activeTable = editor.state.field(expandedTable);
        const scroller =
          activeTable === null
            ? null
            : editor.nodeDOM(activeTable)?.querySelector(".pages-table-scroll");
        const bounds = scroller?.getBoundingClientRect() ?? {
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

        const agentCarets: import("./caret-glide.ts").ObservedCaret[] = [];

        const next: RemoteCaretDisplay[] = collab
          .carets()
          .flatMap((rawPeer: Record<string, unknown>) => {
            const peer = rawPeer as {
              session: string;
              type?: string;
              from?: number;
              to?: number;
              position?: number;
              tag?: string;
              anchor?: string;
              color?: { background?: string; foreground?: string } | null;
              title?: string;
              label?: string;
              idle?: boolean;
              displayName?: string;
              message?: string;
            };
            try {
              if (activeTable !== null && (!scroller || peer.type !== "caret")) return [];
              if (peer.type === "dot")
                return [
                  { ...peer, left: bounds.right - origin.left, top: bounds.top - origin.top },
                ];
              if (peer.type === "bar") {
                const first = editor.coordsAtPos(peer.from ?? 0),
                  last = editor.coordsAtPos(peer.to ?? 0);
                if (!first || !last || last.bottom < visibleTop || first.top > visibleBottom)
                  return [];
                const blockLeft = Math.max(bounds.left, Math.min(first.left, last.left));
                return [
                  {
                    ...peer,
                    left: blockLeft - origin.left,
                    top: first.top - origin.top,
                    height: Math.max(last.bottom - first.top, first.bottom - first.top),
                  },
                ];
              }
              let rect = editor.coordsAtPos(peer.position ?? 0);
              if (!rect || rect.bottom <= rect.top) {
                // When a peer is editing inside a block that this viewer has
                // collapsed (e.g. display math or Mermaid), anchor their caret
                // at the rendered block's edge so presence stays visible.
                const pos = Math.min(Math.max(0, peer.position ?? 0), editor.state.doc.length);
                const block = editor.state.doc.resolve(pos).textblockParent;
                const blockDom = block ? editor.nodeDOM(block.before) : null;
                if (blockDom instanceof Element) {
                  const box = blockDom.getBoundingClientRect();
                  if (box.height > 0) {
                    const height = Math.max(16, Math.min(22, box.height - 8));
                    rect = new DOMRect(box.right - 2, box.top + 4, 2, height);
                  }
                }
              }
              if (!rect) return [];
              if (scroller) {
                // A sticky header or frozen column may cover a body cell.
                // Hit-test the peer's own cell, not just the scroll viewport.
                if (peer.position == null) return [];
                const cell = editor.state.doc.resolve(peer.position).textblockParent;
                const element = cell && editor.nodeDOM(cell.before);
                if (
                  !element ||
                  !scroller.contains(element) ||
                  !element.contains(
                    document.elementFromPoint(rect.left, rect.top + rect.height / 2),
                  )
                )
                  return [];
              }
              if (
                !scroller &&
                motion &&
                article &&
                peer.tag === "agent" &&
                peer.anchor &&
                rect.bottom > rect.top
              )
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
    const stop = bound.observe((event: WordgardBindingEvent) => {
      if (writing || !alive) return;
      try {
        collab.observeChange(event);
        dispatchPeerChange(editor, event, ["blocks", id, "richText"], {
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
      const nextMath = state.field(mathEditorField, false);
      const popoverMath = nextMath && nextMath.name !== "idle" ? nextMath : null;
      setMathEdit((previous) => (previous === popoverMath ? previous : popoverMath));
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
              JSON.stringify(JSON.parse(currentMark.value as string)) !==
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
        ? (image.node.param as { align?: unknown } | null | undefined)
        : null;

      const snapshot: EditorFormatSnapshot = {
        image: !!image,
        imageAlign: validAlignment(imageParam?.align) ? String(imageParam?.align) : "inline",
        // A selected image or dataframe: text style, marks and lists don't apply.
        atom:
          selectedAtom(state)?.node.type === PagesDataframe ||
          selectedAtom(state)?.node.type === PagesLiveTable
            ? "dataframe"
            : selectedAtom(state)?.node.type === PagesView
              ? "chart"
              : selectedImage(state)
                ? "image"
                : null,
        table: !!selectedTable(state),
        expandedTable: state.field(expandedTable) !== null,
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
      const textColor = selectionTextColor(state);
      snapshot.textColor = textColor.color;
      snapshot.textColorPresent = textColor.colors.length > 0;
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

    let pointerStart: { x: number; y: number } | null = null;

    const pointerdown = (event: PointerEvent) => {
      pointerStart = { x: event.clientX, y: event.clientY };
    };

    const click = (event: MouseEvent) => {
      const targetEl = event.target as { closest?: (selector: string) => Element | null } | null;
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
      if (thread) {
        closeExpandedTable(editor);
        latest.current.onRevealComment?.(thread, "passage");
      }
    };
    // A middle click fires auxclick, not click.

    const auxclick = (event: MouseEvent) => {
      if (!editor.editable || !wantsNewTab(event)) return;
      const targetEl = event.target as { closest?: (selector: string) => Element | null } | null;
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
      setMathEdit(null);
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
  const barShown = mobile && editable && !pickingParagraph && !!(format?.focused || barFocus);
  // Tapping a line low on the screen brings up the keyboard and the bar on top
  // of it. Scroll the caret clear of them without waiting for a keystroke.
  useEffect(() => {
    if (!barShown) return;
    const subscription = caretCovered().subscribe(() => {
      const editor = view.current;
      if (!editor?.hasFocus) return;
      editor.dispatch({ effects: Wordgard.scrollIntoView(editor.state.selection.head) });
    });
    return () => subscription.unsubscribe();
  }, [barShown]);
  useEffect(() => {
    const editor = view.current,
      element = toolbar.current;
    if (!editor || !element || !toolbarHost || !toolbarUsable) {
      setPlacement({ state: "idle" });
      return;
    }

    const column = toolbarHost instanceof HTMLElement ? toolbarHost : null;
    let frame: number | null = null;
    let dragging = false;
    const position = () => {
      frame = null;
      // Freeze the overlay while the pointer is choosing a new range. Moving it
      // into a dock here shifts the text underneath the selection gesture.
      if (dragging) return;

      let next: import("./selection-toolbar.ts").ToolbarPlacement = { state: "idle" };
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
      // The pinned bar's left edge follows the text column.
      if (toolbarOpen && column) {
        const pad = parseFloat(getComputedStyle(column).paddingLeft) || 0;
        const offset = Math.round(
          editor.dom.getBoundingClientRect().left - column.getBoundingClientRect().left - pad,
        );
        column.style.setProperty("--toolbar-column-offset", `${Math.max(0, offset)}px`);
      }
      if (contextual && !toolbarOpen) {
        const box = element.getBoundingClientRect(),
          code = selectedCodeBlock(editor.state),
          start = editor.coordsAtPos(selection.from),
          end = editor.coordsAtPos(selection.to);
        next =
          start && end
            ? selectionToolbarPlacement({
                start,
                end,
                width: box.width,
                height: box.height,
                block: code ? editor.nodeDOM(code.before)?.getBoundingClientRect() : undefined,
                viewport: visibleViewport(),
              })
            : { state: "corner" };
        // Hiding drops focus from the bar's controls and leaves an open menu
        // with no bar. The editor takes focus, which also closes the menu.
        if (
          next.state === "away" &&
          (element.contains(document.activeElement) ||
            element.querySelector('[aria-expanded="true"]'))
        )
          editor.focus();
      }
      setPlacement((previous) => (sameToolbarPlacement(previous, next) ? previous : next));
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(position);
    };

    const down = (event: PointerEvent) => {
      const targetNode = event.target as Node | null;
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

    const listeners: Array<[EventTarget | null | undefined, string, EventListener]> = [
      [window, "resize", schedule],
      [window, "scroll", schedule],
      [document, "focusin", schedule],
      [document, "pointerdown", down as EventListener],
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
      column?.style.removeProperty("--toolbar-column-offset");
    };
  }, [toolbarHost, toolbarOpen, toolbarUsable, editable, generation, mobile]);

  const pickColor: PickColor = (kind, value) => {
    const editor = view.current;
    if (!editor?.editable || !editable || editor.state.selection instanceof GardSelection.Node)
      return;
    try {
      if (value) Command.dispatch(editor, kind === "color" ? setTextColor : setHighlight, value);
      else Command.dispatch(editor, kind === "color" ? clearTextColor : clearHighlight);
      editor.focus();
    } catch (error) {
      report(error);
    }
  };

  /** Create a live table on the Page, then place it where the caret was. */
  async function insertLiveTable(editor: Wordgard) {
    const bound = binding.current;
    if (!bound || creatingTable.current || selectedTable(editor.state)) return;
    creatingTable.current = true;
    try {
      const target = captureImageInsertion(replica, id, editor, bound.current.map);
      const placed = new Set<string>();
      editor.state.doc.iterate((node) => {
        const table =
          node.type === PagesLiveTable && readLiveTableNode((node as { param?: unknown }).param);
        if (table) placed.add(table.table_id);
      });
      const table_id = await createLiveTable(target.pageId, placed);
      if (view.current !== editor || binding.current !== bound || !editor.editable) return;
      const at = resolveImageInsertion(replica, target, bound.current.map);
      const changes = ChangeSet.create(editor.state.doc, {
        from: at,
        fit: [PagesLiveTable.of({ table_id })],
      });
      editor.dispatch({ changes, scrollIntoView: true, userEvent: "insert.live-table" });
    } catch (error) {
      report(error);
    } finally {
      creatingTable.current = false;
    }
  }
  function run(name: string) {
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
      if (name === "live-table") return void insertLiveTable(editor);
      if (name === "table") insertTable(editor);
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
  // Mobile bar commands act only while this editor or its bar holds focus,
  // or when the press on the bar began while the editor had it: iOS can take
  // focus from the editor between a button's pointerdown and its click.
  function ownsBar() {
    const editor = view.current;
    return (
      !!editor &&
      (editor.hasFocus ||
        !!mobileBar.current?.contains(document.activeElement) ||
        performance.now() - barPressed.current < BAR_PRESS_MS)
    );
  }
  function chooseImage() {
    const editor = view.current;
    if (!editor || !editable || imageStatus?.pending || !binding.current) return;
    try {
      imageTarget.current = captureImageInsertion(replica, id, editor, binding.current.current.map);
      imageInput.current?.click();
    } catch (error) {
      setImageStatus({ pending: false, message: editorErrorMessage(error), retryable: false });
    }
  }

  function toolbarKeys(event: import("react").KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      view.current?.focus();
      return;
    }
    const targetEl = event.target as HTMLElement | null;
    if (
      !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) ||
      targetEl?.tagName === "SELECT"
    )
      return;
    const controls = [
      ...event.currentTarget.querySelectorAll("button:not(:disabled),select:not(:disabled)"),
    ] as HTMLElement[];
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
        if (!editor?.editable || !selection || !selection.node.is(PagesImage)) return;
        const align = event.target.value;
        const attrs = { ...selection.node.param };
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
  function formatButton([name, label, Icon]: FormatCommand) {
    const action = actions.has(name);
    const comment = name === "comment";
    // With nothing selected, the pinned bar's Comment takes the caret's
    // paragraph, as the phone bar's does. A commenter's read-only editor has
    // no caret, so there Comment needs a selection.
    const paragraph =
      comment &&
      editable &&
      toolbarOpen &&
      !format?.comment &&
      format?.commentScope === "paragraph";
    const shown = paragraph ? MOBILE_COMMENT_LABELS.paragraph : label;
    return (
      <button
        key={name}
        className={`toolbar-button${comment ? " toolbar-comment" : ""}${format?.[name] && !action ? " is-active" : ""}`}
        aria-label={shown}
        title={shown}
        aria-pressed={action ? undefined : !!format?.[name]}
        disabled={
          !(editable || (comment && commentable)) || (action && !format?.[name] && !paragraph)
        }
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => (paragraph ? commentHere() : run(name))}
      >
        <Icon size={18} aria-hidden="true" />
        {comment && <span>Comment</span>}
      </button>
    );
  }
  const separator = <span className="toolbar-separator" role="separator" />;
  const styleLabel = STYLE_LABELS[format?.style ?? "p"] ?? STYLE_LABELS.p;
  // The text style, then every mark and list: the phone bar's Format menu
  // (MobileBar.tsx) draws the same grid.
  const formatMenu = (
    <ToolbarMenu
      label={`${styleLabel}, text style`}
      menuLabel="Text style and formatting"
      title="Text style and formatting"
      className="toolbar-button toolbar-menu-button toolbar-format"
      menuClassName="toolbar-menu"
      disabled={!editable}
      arrows
      trigger={
        <>
          <ALargeSmall size={18} aria-hidden="true" />
          <span>{styleLabel}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </>
      }
    >
      {(close) => (
        <FormatGrid
          format={format}
          editable={editable}
          styles={TEXT_STYLES}
          rows={FORMAT_ROWS}
          onStyle={(value) => {
            close();
            run(value === "code" ? "code-block" : value);
          }}
          onPick={(name) => {
            close();
            run(name);
          }}
        />
      )}
    </ToolbarMenu>
  );
  // The desktop bar offers no image while a table is maximized.
  const insertEntries = insertCommands(format).filter(
    ([name]) => name !== "image" || !format?.expandedTable,
  );
  const insertMenu = (
    <ToolbarMenu
      label="Insert"
      className="toolbar-button toolbar-menu-button"
      menuClassName="toolbar-menu"
      disabled={!editable}
      arrows
      trigger={
        <>
          <Plus size={18} aria-hidden="true" />
          <span>Insert</span>
          <ChevronDown size={14} aria-hidden="true" />
        </>
      }
    >
      {(close) =>
        insertEntries.map(([name, label, Icon]) => (
          <button
            key={name}
            type="button"
            role="menuitem"
            disabled={
              !commandEnabled(name, format, editable) || (name === "image" && imageStatus?.pending)
            }
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              // Give the picker a focus target to return to if no file is chosen.
              close(name === "image");
              if (name === "image") chooseImage();
              else run(name);
            }}
          >
            <Icon size={18} aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))
      }
    </ToolbarMenu>
  );
  const getMathAnchorRect = useCallback(() => {
    const editor = view.current;
    if (!editor) return null;
    const target = activeInlineMathTarget(editor);
    if (target) return target.anchorEl.getBoundingClientRect();
    const current = editor.state.field(mathEditorField, false);
    if (!current || current.name === "idle" || current.pos === null) return null;
    const dom = editor.nodeDOM(current.pos);
    return dom instanceof Element ? dom.getBoundingClientRect() : null;
  }, []);

  const handleMathCommit = useCallback(
    (options: {
      allowEmptyRevert: boolean;
      forceOverwrite: boolean;
      rejectSyntaxError?: boolean;
      returnFocus: boolean;
    }) => (view.current ? commitMathEditor(view.current, options) : false),
    [],
  );

  const handleMathCancel = useCallback((returnFocus: boolean) => {
    if (view.current) closeMathEditor(view.current, { returnFocus });
  }, []);

  const handleMathRefocus = useCallback(() => {
    if (view.current) focusInlineMathInput(view.current);
  }, []);

  return (
    <div
      className="rich-editor wordgard-editor"
      data-preview-page={replica.pageId}
      onClickCapture={pickingParagraph ? pickParagraph : undefined}
      onKeyDownCapture={pickingParagraph ? pickParagraph : undefined}
    >
      {toolbarHost &&
        createPortal(
          <div
            ref={toolbar}
            className={`rich-toolbar ${toolbarOpen ? "is-pinned" : "is-contextual"}${placement.state === "beside" ? " is-floating" : ""}`}
            hidden={
              !toolbarUsable ||
              (!toolbarOpen && (placement.state === "idle" || placement.state === "away"))
            }
            style={
              placement.state === "beside"
                ? { left: placement.left, top: placement.top }
                : undefined
            }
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
              const targetEl = event.target as {
                closest?: (selector: string) => Element | null;
              } | null;
              if (!targetEl?.closest?.("button,select,input,[role='menu']")) event.preventDefault();
            }}
            onKeyDown={toolbarKeys}
          >
            {toolbarOpen &&
              HISTORY_COMMANDS.map(([name, label, Icon]) => (
                <button
                  key={name}
                  className="toolbar-button"
                  aria-label={label}
                  title={label}
                  disabled={!commandEnabled(name, format, editable)}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => run(name)}
                >
                  <Icon size={18} aria-hidden="true" />
                </button>
              ))}
            {toolbarOpen && separator}
            {!editable ? (
              formatButton(commentControl)
            ) : format?.atom || format?.nodeSelected ? (
              // A selected node: text style, marks and lists don't apply to
              // it. Insert (an image goes in after the node) and Comment do.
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
                {toolbarOpen && !format?.expandedTable && insertMenu}
                {formatButton(commentControl)}
              </>
            ) : (
              <>
                {formatMenu}
                {/* In a code block the text style and Comment are what apply. */}
                {!format?.codeBlock && (
                  <>
                    {separator}
                    {SELECTION_COMMANDS.map(formatButton)}
                    <HighlightMenu format={format} editable={editable} onPick={pickColor} />
                  </>
                )}
                {/* The bubble keeps Insert only inside a table, for its row
                    and column actions. */}
                {(toolbarOpen || format?.table) && (
                  <>
                    {separator}
                    {insertMenu}
                  </>
                )}
                {separator}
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
      {barShown && (
        <MobileBar
          imageAlignmentControl={imageAlignmentControl}
          barRef={mobileBar}
          format={format}
          editable={editable}
          styles={TEXT_STYLES}
          editorDom={view.current?.dom}
          onColor={(kind, value) => ownsBar() && pickColor(kind, value)}
          onRun={(name) => ownsBar() && run(name)}
          onStyle={(value) => ownsBar() && run(value === "code" ? "code-block" : value)}
          onImage={() => ownsBar() && chooseImage()}
          onComment={() => ownsBar() && commentHere()}
          onPress={() => {
            // Each press while the bar is this editor's renews the claim, so
            // a pick from a menu that stayed open a while still counts.
            if (ownsBar()) barPressed.current = performance.now();
          }}
          onGoTo={() => {
            if (!ownsBar()) return;
            // Blur first: the keyboard closes, the header returns, and closing
            // the sheet doesn't put focus, and the keyboard, back over it.
            (document.activeElement as HTMLElement | null)?.blur();
            latest.current.onGoTo?.();
          }}
          onFocusChange={setBarFocus}
        />
      )}
      <div ref={mount} />
      <div ref={caretLayer} className="wordgard-caret-layer" aria-hidden="true">
        {glide.enabled && <div ref={ghostLayer} className="agent-caret-ghosts" />}
        {remoteCarets.map((peer) => {
          const color: CustomStyle | undefined = peer.color
            ? {
                "--peer-color": peer.color.background,
                "--peer-foreground": peer.color.foreground,
              }
            : undefined;
          if (peer.type === "bar") {
            const barStyle: CustomStyle = {
              ...color,
              left: peer.left,
              top: peer.top,
              height: peer.height,
            };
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
            const dotStyle: CustomStyle = { ...color, left: peer.left, top: peer.top };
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

          const caretStyle: CustomStyle = {
            ...color,
            left: peer.left,
            top: peer.top,
            height: peer.height,
          };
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
      {mathEdit && view.current && (
        <MathPopover
          state={mathEdit}
          getAnchorRect={getMathAnchorRect}
          onCommit={handleMathCommit}
          onCancel={handleMathCancel}
          onRefocus={handleMathRefocus}
        />
      )}
    </div>
  );
}
