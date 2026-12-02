// @ts-check
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as A from "@automerge/automerge/slim";
import { Wordgard, KeyBinding } from "wordgard/editor";
import { GardState, Transaction } from "wordgard/state";
import { Command, toggleMark, toggleList, listIsActive, canAddMarkInRange } from "wordgard/command";
import { history } from "wordgard/history";
import { tables } from "wordgard/table";
import {
  blockDoc,
  paragraph,
  heading,
  lineBreak,
  strong,
  emphasis,
  code,
  codeBlock,
  bulletList,
  orderedList,
  blockquote,
} from "wordgard/schema";
import {
  Bold,
  Italic,
  Strikethrough as StrikethroughIcon,
  Code as CodeIcon,
  List,
  ListTodo,
  Link as LinkIcon,
} from "lucide-react";
import {
  decode,
  encode,
  elements,
  Strong,
  Emphasis,
  Strikethrough,
  Code,
  BulletList,
  TaskList,
  PagesLink,
  PagesImage,
  pastedCommentHTML,
} from "./wordgard-model.mjs";
import { taskLists } from "./wordgard-task-lists.mjs";
import { markdownShortcuts } from "./wordgard-shortcuts.mjs";
import { tablePresentation, tableKeys } from "./wordgard-tables.mjs";
import { setUploadPreview, uploadPreview, uploadPreviews } from "./upload-preview.mjs";
import { createCommentImageUploader, imageFiles } from "./comment-image.mjs";
import { codeHighlighting } from "./code-highlight.mjs";
import {
  insertPlainLineBreak,
  wordgardCodeNewlines,
  wordgardForeignMarks,
  wordgardListStarts,
} from "./wordgard-binding.mjs";
import { projectChanges } from "./wordgard-projection.mjs";
import { linkDestination } from "./link-destination.mjs";
import { pagesLinkShape } from "./page-link-shape.mjs";
import { pageChits } from "./page-chits.mjs";
import { bareLinkPaste } from "./bare-links.mjs";
import { CurrentPage, CurrentProject } from "./current-page.mjs";
import { registerEditor } from "./editor-focus.mjs";
import { PROSE_ENTRY_ATTRIBUTES } from "./prose-entry.mjs";
import {
  COMMENT_MAX_BYTES,
  COMMENT_MAX_LENGTH,
  commentDraftText,
  commentSpansMeasure,
} from "../model/comment-text.mjs";
import "./wordgard.css";

/**
 * @typedef {import("wordgard/editor").Wordgard} WordgardEditor
 * @typedef {import("wordgard/state").GardState} GardStateInstance
 * @typedef {import("lucide-react").LucideIcon} LucideIcon
 * @typedef {import("./comment-composer.mjs").CommentDraftBody} CommentDraftBody
 * @typedef {import("../model/comment-text.mjs").CommentSpan} CommentSpan
 * @typedef {{ text: string; spans: CommentSpan[] }} CommentRichTextDraft
 * @typedef {{ pageId?: string | null; canUpload?: boolean }} CommentRichTextImages
 * @typedef {
 *   | { name: string; Icon: LucideIcon; kind: "mark"; arg: typeof Strong }
 *   | { name: string; Icon: LucideIcon; kind: "list"; arg: typeof BulletList }
 * } ToolbarControl
 * @typedef {{
 *   value: CommentDraftBody;
 *   onChange: (draft: CommentRichTextDraft) => void;
 *   onError: (message: string) => void;
 *   disabled?: boolean;
 *   label: string;
 *   images?: CommentRichTextImages | null;
 *   onUploadingChange?: (uploading: boolean) => void;
 * }} CommentRichTextProps
 * @typedef {{
 *   message: { content_error?: string | null; body?: string | null };
 *   source: unknown;
 * }} CommentContentProps
 */

/** @param {boolean} editable */
const permissions = (editable) => [
  GardState.readOnly.of(!editable),
  Wordgard.editable.of(editable),
];
const quiet = () => [Transaction.remote.of(true), Transaction.addToHistory.of(false)];
/** @type {readonly ToolbarControl[]} */
const controls = [
  { name: "Bold", Icon: Bold, kind: "mark", arg: Strong },
  { name: "Italic", Icon: Italic, kind: "mark", arg: Emphasis },
  { name: "Strikethrough", Icon: StrikethroughIcon, kind: "mark", arg: Strikethrough },
  { name: "Inline code", Icon: CodeIcon, kind: "mark", arg: Code },
  { name: "Bulleted list", Icon: List, kind: "list", arg: BulletList },
  { name: "Task list", Icon: ListTodo, kind: "list", arg: TaskList },
];

// Comments use the document's native vocabulary, so tables and images an agent
// writes render here too. Drafts stay local until Send; posted messages are
// never edited by a viewer selection.
/** `currentPageId()` names the Page open in this tab, whose own links get
 * no Page glyph, and `currentProjectId()` the Project whose content is open,
 * whose own links get no Project glyph.
 * @param {{ currentPageId?: () => string | null; currentProjectId?: () => string | null }} [options]
 */
function nativeConfig({ currentPageId = () => null, currentProjectId = () => null } = {}) {
  return [
    blockDoc(),
    paragraph(),
    heading(),
    lineBreak(),
    strong(),
    emphasis(),
    code(),
    bulletList(),
    orderedList(),
    taskLists(),
    blockquote(),
    codeBlock(),
    markdownShortcuts(),
    tables({ cellContent: "inline", cellSpanning: false }),
    tablePresentation,
    tableKeys,
    GardState.schemaElement.of(elements),
    // Comments can't hold a dataframe: a pasted one becomes its title. An
    // aside from outside Pages pastes as its content.
    Wordgard.clipboardInputHTMLFilter.of((html) => pastedCommentHTML(html)),
    // A pasted URL becomes a bare link, as in Page blocks.
    bareLinkPaste(),
    wordgardCodeNewlines,
    wordgardForeignMarks,
    wordgardListStarts,
    codeHighlighting,
    KeyBinding.of({ key: "Shift-Enter", run: insertPlainLineBreak }),
    // The same shape as Page blocks: a link to another Page gets its glyph
    // and the hover card's hooks; the open Page's own links don't.
    pagesLinkShape({ currentPageId, currentProjectId }),
    pageChits({ currentPageId, currentProjectId }),
  ];
}

/** The editor tree a draft body (comment-composer.mjs) shows: its spans,
 * or an empty paragraph.
 * @param {CommentDraftBody} value
 */
const draftDoc = (value) =>
  decode(value && typeof value === "object" && Array.isArray(value.spans) ? value.spans : []).doc;

/**
 * `value` is the draft body: `{ text, spans }` or "" for an empty draft.
 * Each edit calls `onChange({ text, spans })` with the editor's own spans
 * (encode), which are what Send stores; no Markdown is involved. Replacing
 * `value` with a different object (a cleared draft) resets the editor.
 *
 * `images` turns on image paste and drop: `{ pageId, canUpload }`. Uploads use
 * the Page's asset endpoint, and the draft gets the asset URL the way Page
 * Markdown does. `onUploadingChange(boolean)` lets the form hold Send while
 * an image uploads.
 * @param {CommentRichTextProps} props
 */
export function CommentRichText({
  value,
  onChange,
  onError,
  disabled,
  label,
  images,
  onUploadingChange,
}) {
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const mount = useRef(null);
  /** @type {import("react").RefObject<WordgardEditor | null>} */
  const view = useRef(null);
  const compartment = useRef(GardState.Compartment.define());
  const currentPageId = useContext(CurrentPage);
  const currentProjectId = useContext(CurrentProject);
  const latest = useRef({
    value,
    onChange,
    onError,
    disabled,
    images,
    onUploadingChange,
    currentPageId,
    currentProjectId,
  });
  latest.current = {
    value,
    onChange,
    onError,
    disabled,
    images,
    onUploadingChange,
    currentPageId,
    currentProjectId,
  };
  const lastValue = useRef(value);
  /** @type {import("react").RefObject<ReturnType<typeof createCommentImageUploader> | null>} */
  const uploader = useRef(null);
  const [editor, setEditor] = useState(/** @type {WordgardEditor | null} */ (null));
  const [format, setFormat] = useState(/** @type {Record<string, boolean>} */ ({}));
  const [imageProblem, setImageProblem] = useState("");
  const [link, setLink] = useState(/** @type {{ from: number; to: number } | null} */ (null));
  const [href, setHref] = useState("");
  const [linkError, setLinkError] = useState("");
  /** @type {import("react").RefObject<HTMLInputElement | null>} */
  const linkInput = useRef(null);
  useEffect(() => {
    if (link) linkInput.current?.focus();
  }, [link]);
  // A phone tap focuses this textbox immediately after the composer mounts.
  useLayoutEffect(() => {
    if (!mount.current) return;
    let alive = true;
    /** @param {GardStateInstance} state */
    function refreshFormatting(state) {
      if (!alive) return;
      const selection = state.selection;
      /** @type {Record<string, boolean>} */
      const next = Object.fromEntries(
        controls.map((control) => [
          control.name,
          control.kind === "list"
            ? listIsActive(control.arg)(state)
            : selection.empty
              ? !!control.arg.isInSet(state.sel.activeMarks)
              : !selection.ranges.some((range) =>
                  canAddMarkInRange(state.doc, range.from, range.to, control.arg),
                ),
        ]),
      );
      setFormat((previous) =>
        controls.every((control) => previous[control.name] === next[control.name])
          ? previous
          : next,
      );
    }
    // Where a pasted or dropped image will land, until its upload starts.
    /** @type {{ pos: number; file: File } | null} */
    let landing = null;
    const imageUploader = createCommentImageUploader({
      pageId: latest.current.images?.pageId ?? "",
      insert(asset, alt) {
        const pending = editor.state.field(uploadPreview, false);
        if (!alive || !pending || editor.state.readOnly)
          throw Error("The draft changed while the image uploaded. Add it again.");
        editor.dispatch({
          changes: {
            from: pending.pos,
            insert: [PagesImage.of({ src: asset.url, alt, title: null })],
            fit: true,
          },
          effects: setUploadPreview.of(null),
          userEvent: "input.image",
          annotations: history.isolate.of(true),
        });
      },
      onState(state) {
        if (!alive) return;
        setImageProblem(state.name === "failed" ? state.message : "");
        latest.current.onUploadingChange?.(state.name === "uploading");
        if (state.name === "uploading" && landing) {
          const { pos, file } = landing;
          landing = null;
          const preview = {
            resolve: () => pos,
            src: "",
            name: file.name ?? "",
            onCancel: () => imageUploader.cancel(),
          };
          editor.dispatch({ effects: setUploadPreview.of(preview), annotations: quiet() });
          // A data: URL of the file shows while it uploads (the page CSP
          // allows data: images, not blob:).
          if (typeof FileReader === "function") {
            const reader = new FileReader();
            reader.onload = () => {
              const current = editor.state.field(uploadPreview, false);
              if (
                !alive ||
                imageUploader.state.name !== "uploading" ||
                current?.resolve !== preview.resolve
              )
                return;
              editor.dispatch({
                effects: setUploadPreview.of({
                  ...preview,
                  resolve: () => current.pos,
                  src: typeof reader.result === "string" ? reader.result : "",
                }),
                annotations: quiet(),
              });
            };
            reader.readAsDataURL(file);
          }
        } else if (state.name !== "uploading" && editor.state.field(uploadPreview, false))
          editor.dispatch({ effects: setUploadPreview.of(null), annotations: quiet() });
      },
    });
    uploader.current = imageUploader;
    /**
     * @param {File[]} files
     * @param {number} [pos]
     * @returns {boolean}
     */
    const acceptImages = (files, pos) => {
      if (!files.length || !latest.current.images) return false;
      if (latest.current.disabled) return true;
      landing = { pos: pos ?? editor.state.selection.to, file: files[0] };
      const handled = imageUploader.accept(files, { canUpload: latest.current.images.canUpload });
      landing = null;
      return handled;
    };
    const editor = Wordgard.create({
      parent: mount.current,
      doc: draftDoc(latest.current.value),
      config: [
        ...nativeConfig({
          currentPageId: () => latest.current.currentPageId,
          currentProjectId: () => latest.current.currentProjectId,
        }),
        uploadPreviews,
        Wordgard.domEventHandler("paste", (event) => acceptImages(imageFiles(event.clipboardData))),
        Wordgard.domEventHandler("drop", (event) => {
          const files = imageFiles(event.dataTransfer);
          if (!files.length) return false;
          return acceptImages(
            files,
            editor.posAtCoords({ x: event.clientX, y: event.clientY })?.pos,
          );
        }),
        history(),
        compartment.current.of(permissions(!latest.current.disabled)),
        Wordgard.editorAttributes.of({ class: "wordgard-document" }),
        Wordgard.contentAttributes.of({
          "aria-label": label,
          role: "textbox",
          "aria-multiline": "true",
          ...PROSE_ENTRY_ATTRIBUTES,
        }),
        Wordgard.exceptionSink.of((error) => {
          const message = error instanceof Error ? error.message : String(error ?? "");
          latest.current.onError(message);
        }),
        Wordgard.transactionListener.of((transactions) => {
          if (!alive) return;
          for (const tr of transactions) {
            if (!tr.docChanged || tr.annotation(Transaction.remote)) continue;
            // Offsets belong to the draft revision at which the link UI opened.
            // Re-select rather than applying a stale range after another edit.
            setLink(null);
            setLinkError("");
            if (imageUploader.state.name === "failed") imageUploader.cancel();
            try {
              /** @type {CommentSpan[]} */
              const spans = encode(tr.state.doc);
              const draft = { text: commentDraftText(spans), spans };
              lastValue.current = draft;
              latest.current.onChange(draft);
              // The content rule's limits (comment-content.mjs): text
              // characters, not block markers, and the stored bytes.
              latest.current.onError(
                commentSpansMeasure(spans).length > COMMENT_MAX_LENGTH ||
                  new TextEncoder().encode(JSON.stringify(spans)).length > COMMENT_MAX_BYTES
                  ? "This comment is too large. Shorten it before sending."
                  : "",
              );
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error ?? "");
              latest.current.onError(message);
            }
          }
        }),
        Wordgard.updateListener.of(() => {
          refreshFormatting(editor.state);
        }),
      ],
    });
    view.current = editor;
    const forget = registerEditor(editor);
    setEditor(editor);
    refreshFormatting(editor.state);
    return () => {
      forget();
      imageUploader.destroy();
      latest.current.onUploadingChange?.(false);
      alive = false;
      uploader.current = null;
      editor.dom.remove();
      view.current = null;
    };
  }, [label]);
  useEffect(() => {
    view.current?.dispatch({
      effects: compartment.current.reconfigure(permissions(!disabled)),
      annotations: quiet(),
    });
  }, [disabled]);
  useEffect(() => {
    if (!view.current || value === lastValue.current) return;
    lastValue.current = value;
    // The draft was replaced: an upload's insertion point is gone with it.
    if (uploader.current?.state.name === "uploading") uploader.current.cancel();
    view.current.dispatch({
      changes: projectChanges(view.current.state.doc, draftDoc(value)),
      effects: view.current.state.field(uploadPreview, false) ? setUploadPreview.of(null) : [],
      annotations: quiet(),
    });
  }, [value]);
  /** @param {ToolbarControl} control */
  function run(control) {
    if (!editor?.editable) return;
    try {
      if (control.kind === "list") Command.dispatch(editor, toggleList, control.arg);
      else Command.dispatch(editor, toggleMark, control.arg);
      editor.focus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "");
      onError(message);
    }
  }
  /** @param {import("react").KeyboardEvent<HTMLDivElement>} event */
  function toolbarKeys(event) {
    // Keys from a portaled child still bubble through its React parent; only
    // the toolbar's own buttons navigate here.
    const targetNode = /** @type {Node | null} */ (event.target);
    if (event.defaultPrevented || !event.currentTarget.contains(targetNode)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      editor?.focus();
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = /** @type {HTMLButtonElement[]} */ ([
      ...event.currentTarget.querySelectorAll("button:not(:disabled)"),
    ]);
    const targetButton = /** @type {HTMLButtonElement | null} */ (event.target);
    const index = targetButton ? buttons.indexOf(targetButton) : -1;
    if (!buttons.length || index < 0) return;
    event.preventDefault();
    buttons[
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length
    ].focus();
  }
  return (
    <div className="comment-rich-editor wordgard-editor">
      <div
        className="comment-formatting"
        role="toolbar"
        aria-label={`${label} formatting`}
        onKeyDown={toolbarKeys}
      >
        {controls.map((control) => {
          const { name, Icon } = control;
          return (
            <button
              key={name}
              type="button"
              className={`toolbar-button${format[name] ? " is-active" : ""}`}
              title={name}
              aria-label={name}
              aria-pressed={Boolean(format[name])}
              disabled={disabled}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => run(control)}
            >
              <Icon size={16} aria-hidden="true" />
            </button>
          );
        })}
        <button
          type="button"
          className="toolbar-button"
          aria-label="Link"
          title="Link"
          disabled={disabled}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            const range = editor?.state.selection;
            if (!range || range.empty) {
              setLinkError("Select text to add a link.");
              return;
            }
            setLinkError("");
            setLink({ from: range.from, to: range.to });
            setHref("");
          }}
        >
          <LinkIcon size={16} aria-hidden="true" />
        </button>
      </div>
      {link && (
        <div
          className="comment-link-editor"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setLink(null);
              setLinkError("");
              editor?.focus();
            }
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.querySelector("button")?.click();
            }
          }}
        >
          <input
            ref={linkInput}
            aria-label="Comment link URL"
            value={href}
            onChange={(event) => setHref(event.target.value)}
            placeholder="https://…"
          />
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              if (!editor?.editable || !linkDestination(href, location.href)) {
                setLinkError("Enter a valid web, email, or telephone link.");
                return;
              }
              editor.dispatch({
                changes: { ...link, add: PagesLink.of({ href, title: null }) },
                userEvent: "input.link",
                annotations: history.isolate.of(true),
              });
              setLink(null);
              setLinkError("");
              editor.focus();
            }}
          >
            Apply
          </button>
          <button
            type="button"
            onClick={() => {
              setLink(null);
              setLinkError("");
              editor?.focus();
            }}
          >
            Cancel
          </button>
        </div>
      )}
      {linkError && (
        <p className="error" role="status">
          {linkError}
        </p>
      )}
      {imageProblem && (
        <p className="error" role="status">
          {imageProblem}
        </p>
      )}
      <div ref={mount} className="comment-rich-scroll" />
    </div>
  );
}

/** @param {CommentContentProps} props */
export function CommentContent({ message, source }) {
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const mount = useRef(null);
  const currentPageId = useContext(CurrentPage);
  const currentProjectId = useContext(CurrentProject);
  const current = useRef({ pageId: currentPageId, projectId: currentProjectId });
  current.current = { pageId: currentPageId, projectId: currentProjectId };
  const unavailable = message.content_error === "rich_text_unavailable";
  const [problem, setProblem] = useState(false);
  useEffect(() => {
    setProblem(false);
    if (unavailable || !mount.current) return;
    /** @type {WordgardEditor | undefined} */
    let editor;
    try {
      const docSource = /** @type {A.Doc<Record<string, unknown>>} */ (source);
      editor = Wordgard.create({
        parent: mount.current,
        doc: decode(A.spans(docSource, ["richText"])).doc,
        config: [
          ...nativeConfig({
            currentPageId: () => current.current.pageId,
            currentProjectId: () => current.current.projectId,
          }),
          ...permissions(false),
          Wordgard.editorAttributes.of({ class: "wordgard-document" }),
          Wordgard.exceptionSink.of(() => setProblem(true)),
        ],
      });
    } catch {
      setProblem(true);
    }
    return () => editor?.dom.remove();
  }, [source, unavailable]);
  return (
    <div className="comment-rich-content wordgard-editor">
      <div ref={mount} hidden={problem || unavailable} />
      {(problem || unavailable) && (
        <>
          <p className="muted">
            {unavailable
              ? "Rich text is unavailable. Its text is shown below without formatting."
              : "This comment could not be formatted. Its current Markdown is shown below."}
          </p>
          <pre>{message.body}</pre>
        </>
      )}
    </div>
  );
}
