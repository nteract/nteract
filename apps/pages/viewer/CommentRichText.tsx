import { exceptionMessage } from "./error-message.ts";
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
} from "./wordgard-model.ts";
import { keySelection } from "./wordgard-key-selection.ts";
import { taskLists } from "./wordgard-task-lists.ts";
import { markdownShortcuts } from "./wordgard-shortcuts.ts";
import { pasteWholeTables, tablePresentation, tableKeys } from "./wordgard-tables.ts";
import { setUploadPreview, uploadPreview, uploadPreviews } from "./upload-preview.ts";
import { createCommentImageUploader, imageFiles } from "./comment-image.ts";
import { codeHighlighting } from "./code-highlight.ts";
import {
  insertPlainLineBreak,
  wordgardCodeNewlines,
  wordgardForeignMarks,
  wordgardListJoins,
  wordgardListStarts,
} from "./wordgard-binding.ts";
import { projectChanges } from "./wordgard-projection.ts";
import { linkDestination } from "./link-destination.ts";
import { pagesLinkShape } from "./page-link-shape.ts";
import { pageChits } from "./page-chits.ts";
import { bareLinkPaste } from "./bare-links.ts";
import { createPageMentionContext } from "./mention-context.ts";
import { ViewerProfile } from "./ProfilePicture.tsx";
import { wordgardMentionComponents } from "./wordgard-mentions.ts";
import { CurrentPage, CurrentProject } from "./current-page.ts";
import { registerEditor } from "./editor-focus.ts";
import { PROSE_ENTRY_ATTRIBUTES } from "./prose-entry.ts";
import {
  COMMENT_MAX_BYTES,
  COMMENT_MAX_LENGTH,
  commentDraftText,
  commentSpansMeasure,
} from "../model/comment-text.ts";

export type WordgardEditor = import("wordgard/editor").Wordgard;
export type GardStateInstance = import("wordgard/state").GardState;
export type LucideIcon = import("lucide-react").LucideIcon;
export type CommentDraftBody = import("./comment-composer.ts").CommentDraftBody;
export type CommentSpan = import("../model/comment-text.ts").CommentSpan;
export type CommentRichTextDraft = { text: string; spans: CommentSpan[] };
export type CommentRichTextImages = { pageId?: string | null; canUpload?: boolean };
export type ToolbarControl =
  | { name: string; Icon: LucideIcon; kind: "mark"; arg: typeof Strong }
  | { name: string; Icon: LucideIcon; kind: "list"; arg: typeof BulletList };
export type CommentRichTextProps = {
  value: CommentDraftBody;
  onChange: (draft: CommentRichTextDraft) => void;
  onError: (message: string) => void;
  disabled?: boolean;
  label: string;
  images?: CommentRichTextImages | null;
  onUploadingChange?: (uploading: boolean) => void;
};
export type CommentContentProps = {
  message: { content_error?: string | null; body?: string | null };
  source: unknown;
};

const permissions = (editable: boolean) => [
  GardState.readOnly.of(!editable),
  Wordgard.editable.of(editable),
];
const quiet = () => [Transaction.remote.of(true), Transaction.addToHistory.of(false)];

const controls: readonly ToolbarControl[] = [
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
/**
 * `currentPageId()` names the Page open in this tab, whose own links get
 * no Page glyph, and `currentProjectId()` the Project whose content is open,
 * whose own links get no Project glyph.
 */
function nativeConfig({
  currentPageId = () => null,
  currentProjectId = () => null,
  viewerPrincipal = () => null,
}: {
  currentPageId?: () => string | null;
  currentProjectId?: () => string | null;
  viewerPrincipal?: () => string | null;
} = {}) {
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
    markdownShortcuts({ callouts: false }),
    tables({ cellContent: "inline", cellSpanning: false }),
    tablePresentation,
    tableKeys,
    GardState.schemaElement.of(elements),
    // Comments can't hold a dataframe: a pasted one becomes its title. An
    // aside from outside Pages pastes as its content.
    Wordgard.clipboardInputHTMLFilter.of((html) => pastedCommentHTML(html)),
    // A pasted URL becomes a bare link, as in Page blocks.
    bareLinkPaste(),
    pasteWholeTables,
    wordgardCodeNewlines,
    wordgardForeignMarks,
    wordgardListStarts,
    wordgardListJoins,
    codeHighlighting,
    keySelection,
    KeyBinding.of({ key: "Shift-Enter", run: insertPlainLineBreak }),
    // The same shape as Page blocks: a link to another Page gets its glyph
    // and the hover card's hooks; the open Page's own links don't.
    pagesLinkShape({ currentPageId, currentProjectId }),
    pageChits({ currentPageId, currentProjectId }),
    wordgardMentionComponents({
      mentions: createPageMentionContext(currentPageId, {
        viewerPrincipal,
        inComment: true,
      }),
    }),
  ];
}

/**
 * The editor tree a draft body (comment-composer.ts) shows: its spans,
 * or an empty paragraph.
 */
const draftDoc = (value: CommentDraftBody) =>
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
 */
export function CommentRichText({
  value,
  onChange,
  onError,
  disabled,
  label,
  images,
  onUploadingChange,
}: CommentRichTextProps) {
  const mount: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const view: import("react").RefObject<WordgardEditor | null> = useRef(null);
  const compartment = useRef(GardState.Compartment.define());
  const currentPageId = useContext(CurrentPage);
  const currentProjectId = useContext(CurrentProject);
  const viewerPrincipal = useContext(ViewerProfile)?.principal ?? null;
  const latest = useRef({
    value,
    onChange,
    onError,
    disabled,
    images,
    onUploadingChange,
    currentPageId,
    currentProjectId,
    viewerPrincipal,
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
    viewerPrincipal,
  };
  const lastValue = useRef(value);

  const uploader: import("react").RefObject<ReturnType<typeof createCommentImageUploader> | null> =
    useRef(null);
  const [editor, setEditor] = useState(null as WordgardEditor | null);
  const [format, setFormat] = useState({} as Record<string, boolean>);
  const [imageProblem, setImageProblem] = useState("");
  const [link, setLink] = useState(null as { from: number; to: number } | null);
  const [href, setHref] = useState("");
  const [linkError, setLinkError] = useState("");

  const linkInput: import("react").RefObject<HTMLInputElement | null> = useRef(null);
  useEffect(() => {
    if (link) linkInput.current?.focus();
  }, [link]);
  // A phone tap focuses this textbox immediately after the composer mounts.
  useLayoutEffect(() => {
    if (!mount.current) return;
    let alive = true;

    function refreshFormatting(state: GardStateInstance) {
      if (!alive) return;
      const selection = state.selection;

      const next: Record<string, boolean> = Object.fromEntries(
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

    let landing: { pos: number; file: File } | null = null;
    const imageUploader = createCommentImageUploader({
      pageId: latest.current.images?.pageId ?? "",
      insert(asset, alt) {
        const pending = editor.state.field(uploadPreview, false);
        if (!alive || !pending || editor.state.readOnly)
          throw Error("The draft changed while the image uploaded. Add it again.");
        editor.dispatch({
          changes: {
            from: pending.pos,
            fit: [PagesImage.of({ src: asset.url, alt, title: null })],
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

    const acceptImages = (files: File[], pos?: number): boolean => {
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
          viewerPrincipal: () => latest.current.viewerPrincipal,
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
          const message = exceptionMessage(error ?? "");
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
              const spans: CommentSpan[] = encode(tr.state.doc);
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
              const message = exceptionMessage(error ?? "");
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

  function run(control: ToolbarControl) {
    if (!editor?.editable) return;
    try {
      if (control.kind === "list") Command.dispatch(editor, toggleList, control.arg);
      else Command.dispatch(editor, toggleMark, control.arg);
      editor.focus();
    } catch (error) {
      const message = exceptionMessage(error ?? "");
      onError(message);
    }
  }

  function toolbarKeys(event: import("react").KeyboardEvent<HTMLDivElement>) {
    // Keys from a portaled child still bubble through its React parent; only
    // the toolbar's own buttons navigate here.
    const targetNode = event.target as Node | null;
    if (event.defaultPrevented || !event.currentTarget.contains(targetNode)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      editor?.focus();
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = [
      ...event.currentTarget.querySelectorAll("button:not(:disabled)"),
    ] as HTMLButtonElement[];
    const targetButton = event.target as HTMLButtonElement | null;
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

export function CommentContent({ message, source }: CommentContentProps) {
  const mount: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  const currentPageId = useContext(CurrentPage);
  const currentProjectId = useContext(CurrentProject);
  const viewerPrincipal = useContext(ViewerProfile)?.principal ?? null;
  const current = useRef({
    pageId: currentPageId,
    projectId: currentProjectId,
    viewerPrincipal,
  });
  current.current = { pageId: currentPageId, projectId: currentProjectId, viewerPrincipal };
  const unavailable = message.content_error === "rich_text_unavailable";
  const [problem, setProblem] = useState(false);
  useEffect(() => {
    setProblem(false);
    if (unavailable || !mount.current) return;

    let editor: WordgardEditor | undefined;
    try {
      const docSource = source as A.Doc<Record<string, unknown>>;
      editor = Wordgard.create({
        parent: mount.current,
        doc: decode(A.spans(docSource, ["richText"])).doc,
        config: [
          ...nativeConfig({
            currentPageId: () => current.current.pageId,
            currentProjectId: () => current.current.projectId,
            viewerPrincipal: () => current.current.viewerPrincipal,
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
