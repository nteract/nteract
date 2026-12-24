import { isResponseObject as isMap } from "./response-values.ts";
import { exceptionMessage } from "./error-message.ts";
import React, { useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import { defer } from "rxjs";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Maximize2,
  Globe,
  LockKeyhole,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import { pngDataUrl } from "./chart-snapshots.ts";
import { PreviewCovers } from "./PreviewCovers.tsx";
import { PreviewConfetti } from "./PreviewConfetti.tsx";
import { publishedLinkDescription } from "../shared/preview-description.ts";
import { request } from "./request.ts";
import { uploadPageImage, validateImageFile } from "./image-upload.ts";
import { previewEditorTransition } from "./published-preview-state.ts";
import { previewVisuals, renderPublishedPreview } from "./published-preview-image.ts";
import "./published-preview.css";

// publicationHost emits the editor envelope. Its revision fences the next write.
export function previewResponse(
  value: unknown,
): import("./published-preview-state.ts").PreviewServerValue;
export function previewResponse(value: unknown): unknown {
  if (
    !isMap(value) ||
    !Number.isSafeInteger(value.revision) ||
    !(value.snapshot === null || isMap(value.snapshot))
  )
    throw Error("Invalid published preview response");
  return value;
}

export type PreviewDraft = import("./published-preview-state.ts").PreviewDraft;
export type PreviewEditorState = import("./published-preview-state.ts").PreviewEditorState;
export type PreviewEditorEvent = import("./published-preview-state.ts").PreviewEditorEvent;
export type PreviewLayout = import("./published-preview-state.ts").PreviewLayout;
export type PublishedPreviewSession = {
  previewScreen?: (signal: AbortSignal) => Promise<Blob>;
  pageId: string;
  snapshot?: () => { title?: string } | null | undefined;
};
export type PublishedPreviewProps = {
  session: PublishedPreviewSession;
  projectId?: string | null;
  initialSource?: Element;
  onBack?: () => void;
};

export function imagePath(pageId: string, projectId: string | null | undefined, revision: unknown) {
  return (
    (projectId ? `/project/${projectId}` : `/p/${pageId}`) + "/preview.png?v=" + String(revision)
  );
}

export function PublishedPreview({
  session,
  projectId,
  initialSource,
  onBack,
}: PublishedPreviewProps) {
  const id = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const inspect = useRef<HTMLDialogElement>(null);
  const [compare, setCompare] = useState(false);
  const [square, setSquare] = useState(false);
  const [details, setDetails] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [zoom, setZoom] = useState(false);
  const visuals = useMemo(() => previewVisuals(document, session.pageId), [session.pageId]);
  const initial = initialSource ? visuals.find((v) => v.node === initialSource) : undefined;
  const hasPage = !!session.previewScreen;
  useEffect(() => {
    const el = modal.current;
    el?.showModal?.();
    return () => el?.close?.();
  }, []);
  const [state, dispatch] = useReducer(
    previewEditorTransition,
    null,
    (): PreviewEditorState => ({
      name: "loading",
      draft: {
        title: (
          session.snapshot?.()?.title || (projectId ? "Untitled Project" : "Untitled Page")
        ).slice(0, 160),
        author: "",
        description: "",
        visual: "text",
        layout: "caption",
      },
      value: null,
      prepared: null,
      error: null,
    }),
  );
  const endpoint = `/api/link-preview?page=${encodeURIComponent(session.pageId)}`;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (
      ![
        "loading",
        "rendering",
        "uploading_cover",
        "uploading",
        "publishing",
        "unpublishing",
      ].includes(state.name)
    )
      return;
    const subscription = defer(async (): Promise<PreviewEditorEvent> => {
      if (state.name === "loading")
        return {
          type: "loaded",
          visual: initial?.id,
          value: previewResponse(await request(endpoint, { signal })),
        };
      if (state.name === "rendering") {
        const { draft } = state;
        if (draft.file) validateImageFile(draft.file);
        let screen: File | undefined;
        if (draft.visual === "page" && !draft.file) {
          if (!session.previewScreen) throw Error("Open this Page to capture its first screen.");
          const image = await session.previewScreen(signal);
          screen = new File([image], "First screen." + image.type.split("/")[1], {
            type: image.type,
          });
        }
        const { blob, sourceFile } = await renderPublishedPreview(
          screen ? { ...draft, file: screen } : draft,
          visuals,
          signal,
          session.pageId,
        );
        // The viewer CSP permits data images, not blob URLs. Display the same
        // PNG bytes that uploadPageImage will send after approval.
        const bytes = new Uint8Array(await blob.arrayBuffer());
        signal.throwIfAborted();
        const url = pngDataUrl(bytes);
        return {
          type: "prepared",
          draft: state.draft,
          prepared: { blob, url, sourceFile: sourceFile ?? screen },
        };
      }
      if (state.name === "uploading_cover") {
        const file = state.draft.file ?? state.prepared?.sourceFile;
        validateImageFile(file);
        if (!file) throw Error("Choose a PNG, JPEG, or WebP image.");
        const asset = await uploadPageImage(session.pageId, file, signal);
        return {
          type: "cover_uploaded",
          cover: { asset_id: asset.asset_id, name: file.name.slice(0, 1024) },
        };
      }
      if (state.name === "uploading") {
        if (!state.prepared) throw Error("Prepare a preview first.");
        const blob = state.prepared.blob as File;
        return {
          type: "uploaded",
          asset: await uploadPageImage(session.pageId, blob, signal),
        };
      }
      const asset = state.asset as { asset_id?: string } | null | undefined;
      const value = await request(endpoint, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: state.name === "publishing" ? "publish" : "unpublish",
          expected_revision: state.value?.revision,
          nonce: state.nonce,
          ...(state.name === "publishing" && {
            title: state.draft.title,
            description: state.draft.description,
            author: state.draft.author,
            asset_id: asset?.asset_id,
            cover: state.draft.cover ?? null,
            layout: state.draft.cover ? (state.draft.layout ?? "caption") : "caption",
          }),
        }),
      });
      return { type: "saved", value: previewResponse(value) };
    }).subscribe({
      next: (event) => dispatch(event),
      error: (error) => {
        const message = exceptionMessage(error ?? "");
        dispatch({ type: "failed", error: message, draft: state.draft });
      },
    });
    return () => {
      controller.abort();
      subscription.unsubscribe();
    };
  }, [state.name, state.nonce, state.draft, endpoint, session.pageId, visuals, initial]);
  const { draft, prepared } = state;
  const published = state.value?.snapshot;
  const ready = state.name === "ready";
  const editable = ready || state.name === "rendering" || state.name === "render_failed";
  const saving = ["uploading_cover", "uploading", "publishing", "unpublishing"].includes(
    state.name,
  );
  const showPublic = !!published && (!state.edited || compare);
  const publishedImagePath = imagePath(session.pageId, projectId, state.value?.revision);
  const copy = showPublic ? published : compare ? null : draft;
  const defaultPath =
    typeof state.value?.default_image === "string" ? state.value.default_image : undefined;
  const src = showPublic ? publishedImagePath : compare ? defaultPath : prepared?.url;
  const edit = (patch: Partial<PreviewDraft>) => dispatch({ type: "edit", patch });
  const close = () => {
    if (!saving) onBack?.();
  };
  return (
    <dialog
      ref={modal}
      className="published-preview"
      aria-labelledby={id + "-title"}
      onCancel={(e) => {
        e.preventDefault();
        if (confirm) setConfirm(false);
        else close();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.stopPropagation();
      }}
    >
      <header className="published-preview-header">
        {onBack && (
          <button
            type="button"
            aria-label={initialSource ? "Close link preview" : "Back to sharing"}
            disabled={saving}
            onClick={close}
          >
            {initialSource ? <X size={18} /> : <ArrowLeft size={18} />}
          </button>
        )}
        <h2 id={id + "-title"}>Link preview</h2>
        <small>
          {published ? (
            state.edited ? (
              <>
                <Pencil size={14} />
                Unsaved changes
              </>
            ) : (
              <>
                <Globe size={14} />
                Published
              </>
            )
          ) : (
            <>
              <LockKeyhole size={14} />
              Not published
            </>
          )}
        </small>
      </header>
      {state.name === "loading" ? (
        <p className="preview-notice" role="status">
          Loading preview settings…
        </p>
      ) : (
        state.value && (
          <>
            <div className="published-preview-body" data-compare={compare}>
              <section className="preview-inspect">
                <div className="preview-bar">
                  {!published || state.edited ? (
                    <div className="preview-options">
                      <button
                        type="button"
                        aria-pressed={!compare}
                        disabled={saving}
                        onClick={() => setCompare(false)}
                      >
                        Draft
                      </button>
                      <button
                        type="button"
                        aria-pressed={compare}
                        disabled={saving}
                        onClick={() => setCompare(true)}
                      >
                        {published ? "Public now" : "View default"}
                      </button>
                    </div>
                  ) : (
                    <span>Public now</span>
                  )}
                  <div className="preview-options">
                    <button type="button" aria-pressed={!square} onClick={() => setSquare(false)}>
                      Wide
                    </button>
                    <button type="button" aria-pressed={square} onClick={() => setSquare(true)}>
                      Square
                    </button>
                  </div>
                </div>
                <figure className="preview-card" data-square={square}>
                  {src ? (
                    <img
                      className="published-preview-image"
                      src={src}
                      alt={
                        showPublic
                          ? "Currently published preview"
                          : compare
                            ? "Site default"
                            : "Exact image that will be published"
                      }
                    />
                  ) : (
                    !compare && (
                      <div className="preview-empty">
                        {state.name === "rendering" ? "Preparing preview…" : "No image"}
                      </div>
                    )
                  )}
                  <figcaption>
                    {copy ? (
                      <div className="preview-link-copy">
                        <strong>{copy.title}</strong>
                        {publishedLinkDescription(copy) && <p>{publishedLinkDescription(copy)}</p>}
                      </div>
                    ) : (
                      <span>Links use the site’s default card until you publish.</span>
                    )}
                    <span role="status" className="preview-render-indicator">
                      {state.name === "rendering" && !compare && (
                        <span className="sr-only">Updating preview</span>
                      )}
                    </span>
                    {showPublic ? (
                      <a
                        target="_blank"
                        rel="noreferrer"
                        aria-label="Open published image"
                        href={publishedImagePath}
                      >
                        <ArrowUpRight size={16} />
                      </a>
                    ) : (
                      src && (
                        <button
                          type="button"
                          aria-label="Inspect full image"
                          onClick={() => {
                            setZoom(false);
                            inspect.current?.showModal();
                          }}
                        >
                          <Maximize2 size={16} />
                        </button>
                      )
                    )}
                  </figcaption>
                </figure>
                {square && (
                  <p className="preview-notice">Some apps crop the center of the wide image.</p>
                )}
                <dialog
                  ref={inspect}
                  className="preview-full"
                  onCancel={(e) => e.stopPropagation()}
                >
                  <div className="preview-bar">
                    <strong>Full image · 1200 × 630</strong>
                    <button
                      type="button"
                      aria-label="Close full image"
                      onClick={() => inspect.current?.close()}
                    >
                      <X size={18} />
                    </button>
                  </div>
                  <div>
                    <button
                      type="button"
                      data-zoom={zoom}
                      aria-label={zoom ? "Zoom out" : "Zoom in"}
                      onClick={() => setZoom(!zoom)}
                    >
                      {src && <img alt="Full cover" src={src} />}
                    </button>
                  </div>
                </dialog>
              </section>
              <section className="preview-editor" hidden={compare}>
                <PreviewCovers
                  pageId={session.pageId}
                  visuals={visuals}
                  savedCover={published?.cover}
                  draft={draft}
                  dispatch={dispatch}
                  quick={!!initial}
                  hasPage={hasPage}
                  disabled={!editable}
                  groupName={id + "-layout"}
                />
                <button
                  type="button"
                  className="preview-details-toggle"
                  aria-expanded={details}
                  onClick={() => setDetails(!details)}
                >
                  <Pencil size={16} />{" "}
                  <span>
                    Link details<small>Title, author and description</small>
                  </span>
                  <ChevronRight size={16} />
                </button>
                <div className="preview-fields" data-open={details}>
                  <div className="preview-field">
                    <div className="preview-field-label">
                      <label htmlFor={`${id}-name`}>Preview title</label>
                      <span>{state.draft.title.length}/160</span>
                    </div>
                    <input
                      id={`${id}-name`}
                      value={state.draft.title}
                      maxLength={160}
                      disabled={!editable}
                      onChange={(event) => edit({ title: event.target.value })}
                    />
                  </div>
                  <div className="preview-field">
                    <div className="preview-field-label">
                      <label htmlFor={`${id}-author`}>Author</label>
                      <span>Optional</span>
                    </div>
                    <input
                      id={`${id}-author`}
                      value={state.draft.author ?? ""}
                      maxLength={120}
                      placeholder="Name shown in the byline"
                      disabled={!editable}
                      onChange={(event) => edit({ author: event.target.value })}
                    />
                  </div>
                  <div className="preview-field">
                    <div className="preview-field-label">
                      <label htmlFor={`${id}-description`}>Description</label>
                      <span>Optional</span>
                    </div>
                    <textarea
                      id={`${id}-description`}
                      value={state.draft.description}
                      maxLength={400}
                      rows={2}
                      placeholder="Add a description…"
                      disabled={!editable}
                      onChange={(event) => edit({ description: event.target.value })}
                    />
                  </div>
                </div>
                {published && (
                  <button
                    className="preview-remove"
                    type="button"
                    disabled={!ready}
                    onClick={() => setConfirm(true)}
                  >
                    <Trash2 size={15} />
                    Remove public preview
                  </button>
                )}
              </section>
            </div>
          </>
        )
      )}
      <footer className="published-preview-footer">
        {!!state.error && (
          <p role="alert">
            {String(state.error)}{" "}
            <button
              type="button"
              onClick={() =>
                dispatch({ type: state.name === "render_failed" ? "prepare" : "reload" })
              }
            >
              {state.name === "render_failed" ? "Retry preview" : "Reload settings"}
            </button>
          </p>
        )}
        {state.outcome && (
          <p role="status">
            {state.outcome === "removed" ? "Preview removed." : "Preview published."}
          </p>
        )}
        {state.value &&
          (confirm ? (
            <>
              <p>Restore the site default? Other apps may keep copies they already fetched.</p>
              <div className="preview-actions">
                <button type="button" onClick={() => setConfirm(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!ready}
                  className="preview-primary"
                  onClick={() => {
                    setConfirm(false);
                    dispatch({ type: "unpublish", nonce: crypto.randomUUID() });
                  }}
                >
                  Remove preview
                </button>
              </div>
            </>
          ) : (
            <div className="preview-actions">
              <small>
                <Globe size={15} />
                {saving
                  ? "Saving preview…"
                  : compare || showPublic
                    ? "Page access stays the same."
                    : !draft.title.trim()
                      ? "Enter a preview title."
                      : "Only this card becomes public."}
              </small>
              {compare ? (
                <button className="preview-primary" type="button" onClick={() => setCompare(false)}>
                  Back to draft
                </button>
              ) : showPublic ? (
                <button type="button" className="preview-primary" disabled={saving} onClick={close}>
                  Done
                </button>
              ) : (
                <button
                  className="preview-primary"
                  type="button"
                  disabled={!ready || !prepared || !draft.title.trim()}
                  onClick={() => dispatch({ type: "publish", nonce: crypto.randomUUID() })}
                >
                  {published ? "Update preview" : "Publish preview"}
                </button>
              )}
            </div>
          ))}
      </footer>
      {state.outcome === "created" && <PreviewConfetti />}
    </dialog>
  );
}
