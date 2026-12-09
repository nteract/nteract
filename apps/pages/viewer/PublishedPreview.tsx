import { isResponseObject as isMap } from "./response-values.ts";
import { exceptionMessage } from "./error-message.ts";
import React, { useEffect, useId, useMemo, useReducer } from "react";
import { defer } from "rxjs";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Globe,
  Image,
  Info,
  LoaderCircle,
  LockKeyhole,
  Upload,
  X,
} from "lucide-react";
import { publishedLinkDescription } from "../shared/preview-description.ts";
import { request } from "./request.ts";
import { uploadPageImage, validateImageFile } from "./image-upload.ts";
import { previewEditorTransition } from "./published-preview-state.ts";
import { previewVisuals, renderPublishedPreview } from "./published-preview-image.ts";
import "./published-preview.css";

// publicationHost emits the editor envelope. Its revision fences the next write.
function previewResponse(value: unknown): import("./published-preview-state.ts").PreviewServerValue;
function previewResponse(value: unknown): unknown {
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
  pageId: string;
  snapshot?: () => { title?: string } | null | undefined;
};
export type PublishedPreviewProps = {
  session: PublishedPreviewSession;
  projectId?: string | null;
  onBack?: () => void;
};

const COVER_LAYOUTS: readonly [PreviewLayout, string][] = [
  ["fit", "Fit whole image"],
  ["fill", "Fill the card"],
  ["caption", "Title below"],
];

export function PublishedPreview({ session, projectId, onBack }: PublishedPreviewProps) {
  const id = useId();
  const visuals = useMemo(() => previewVisuals(), []);
  const [state, dispatch] = useReducer(
    previewEditorTransition,
    null,
    (): PreviewEditorState => ({
      name: "loading",
      draft: {
        title: session.snapshot?.()?.title || (projectId ? "Untitled Project" : "Untitled Page"),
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
        return { type: "loaded", value: previewResponse(await request(endpoint, { signal })) };
      if (state.name === "rendering") {
        const { blob, sourceFile } = await renderPublishedPreview(
          state.draft,
          visuals,
          signal,
          session.pageId,
        );
        // The viewer CSP permits data images, not blob URLs. Display the same
        // PNG bytes that uploadPageImage will send after approval.
        const bytes = new Uint8Array(await blob.arrayBuffer());
        signal.throwIfAborted();
        const url = `data:image/png;base64,${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))}`;
        return { type: "prepared", draft: state.draft, prepared: { blob, url, sourceFile } };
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
  }, [state.name, state.nonce, state.draft, endpoint, session, visuals]);
  const visualOnly =
    state.draft.visual !== "text" &&
    (state.draft.layout === "fit" || state.draft.layout === "fill");
  const ready = state.name === "ready";
  const editable = ready || ["rendering", "render_failed"].includes(state.name);
  const canPrepare = ready || state.name === "render_failed";
  const coverName = state.draft.file?.name || state.draft.cover?.name;

  const edit = (patch: Partial<PreviewDraft>) => dispatch({ type: "edit", patch });
  const published = state.value?.snapshot;
  const showPublished = Boolean(published && !state.edited && !state.prepared);
  const busy = !["ready", "failed", "render_failed", "loading"].includes(state.name);
  const publishedRevision =
    typeof state.value?.revision === "string" || typeof state.value?.revision === "number"
      ? String(state.value.revision)
      : "";
  const publishedImagePath = projectId
    ? `/project/${projectId}/preview.png?v=${publishedRevision}`
    : `/p/${session.pageId}/preview.png?v=${publishedRevision}`;
  const errorText =
    typeof state.error === "string" ? state.error : state.error ? String(state.error) : "";
  return (
    <section className="published-preview" aria-labelledby={`${id}-title`}>
      <header className="published-preview-header">
        {onBack && (
          <button
            className="preview-back"
            type="button"
            aria-label="Back to sharing"
            onClick={onBack}
          >
            <ArrowLeft size={18} />
          </button>
        )}
        <h2 id={`${id}-title`}>Link preview</h2>
        <details className="preview-info">
          <summary aria-label="About link previews" title="About link previews">
            <Info size={15} />
          </summary>
          <p>
            Only the approved preview is public; Page access stays the same. Edits don’t update it
            automatically. Other services may cache a copy after removal.
          </p>
        </details>
        <span className="preview-publication-state" data-published={!!published}>
          {published ? <Globe size={13} /> : <LockKeyhole size={13} />}
          {published ? "Published" : "Not published"}
        </span>
      </header>
      {state.name === "loading" ? (
        <p className="preview-loading" role="status">
          Loading preview settings…
        </p>
      ) : (
        <>
          <div className="published-preview-body">
            <figure className="preview-card">
              {state.prepared ? (
                <img
                  className="published-preview-image"
                  src={state.prepared.url}
                  alt="Exact image that will be published"
                />
              ) : showPublished ? (
                <img
                  className="published-preview-image"
                  src={publishedImagePath}
                  alt="Currently published preview"
                />
              ) : (
                <div className="preview-card-draft">
                  {state.draft.visual !== "text" && (
                    <Image size={32} strokeWidth={1.25} aria-hidden="true" />
                  )}
                  {!visualOnly && <strong>{state.draft.title || "Your Page title"}</strong>}
                  {!visualOnly && state.draft.author && <p>by {state.draft.author}</p>}
                  {!visualOnly && state.draft.description && <p>{state.draft.description}</p>}
                </div>
              )}
              {visualOnly && (
                <div className="preview-link-copy">
                  <strong>{state.draft.title}</strong>
                  {(state.draft.author?.trim() || state.draft.description.trim()) && (
                    <p>{publishedLinkDescription(state.draft)}</p>
                  )}
                </div>
              )}
              <figcaption>
                <span>
                  {state.prepared && !["rendering", "failed"].includes(state.name) ? (
                    <>
                      <Check size={13} /> Ready to publish
                    </>
                  ) : showPublished ? (
                    <>
                      <Globe size={13} /> Currently published
                    </>
                  ) : (
                    "Draft"
                  )}
                </span>
                <span>
                  <span
                    className="preview-render-indicator"
                    role="status"
                    title={state.name === "rendering" ? "Updating preview" : undefined}
                  >
                    {state.name === "rendering" && (
                      <>
                        <LoaderCircle size={14} aria-hidden="true" />
                        <span className="sr-only">Updating preview</span>
                      </>
                    )}
                  </span>
                  {showPublished ? (
                    <a
                      target="_blank"
                      rel="noreferrer"
                      href={publishedImagePath}
                      aria-label="Open published image"
                    >
                      <ArrowUpRight size={15} />
                    </a>
                  ) : (
                    <span>1200 × 630</span>
                  )}
                </span>
              </figcaption>
            </figure>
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
            <div className="preview-field">
              <div className="preview-field-label">
                <span className="preview-cover-label">Cover</span>
                <span>Optional</span>
              </div>
              <div className="preview-cover-controls">
                <label className="preview-upload">
                  <Upload size={17} />
                  <span>
                    {state.draft.visual === "text" ? "Add cover" : "Replace cover"}
                    {coverName && <small title={coverName}>{coverName}</small>}
                  </span>
                  <input
                    aria-label="Cover image"
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    disabled={!editable}
                    onChange={(event) =>
                      dispatch({ type: "choose_cover", file: event.target.files?.[0] })
                    }
                  />
                </label>
                {state.draft.visual !== "text" && (
                  <button
                    type="button"
                    className="preview-clear-cover"
                    disabled={!editable}
                    aria-label="Remove cover"
                    onClick={() => dispatch({ type: "choose_visual", visual: "text" })}
                  >
                    <X size={16} />
                  </button>
                )}
              </div>
              {state.draft.visual !== "text" && (
                <fieldset className="preview-layout" disabled={!editable}>
                  <legend className="sr-only">Cover layout</legend>
                  {COVER_LAYOUTS.map(([layout, label]) => (
                    <label key={layout}>
                      <input
                        type="radio"
                        name={`${id}-layout`}
                        value={layout}
                        checked={(state.draft.layout ?? "caption") === layout}
                        onChange={() => dispatch({ type: "choose_layout", layout })}
                      />
                      {label}
                    </label>
                  ))}
                </fieldset>
              )}
              {visuals.length > 0 && (
                <div className="preview-page-visuals" role="group" aria-label="Page visuals">
                  {visuals.map((item) => (
                    <button
                      type="button"
                      key={item.id}
                      disabled={!editable}
                      aria-pressed={state.draft.visual === item.id}
                      onClick={() => dispatch({ type: "choose_visual", visual: item.id })}
                    >
                      <Image size={14} />
                      {item.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <footer className="published-preview-footer">
            {errorText && (
              <p role="alert">
                {errorText}{" "}
                <button
                  className="preview-text-button"
                  type="button"
                  onClick={() =>
                    dispatch({ type: state.name === "render_failed" ? "prepare" : "reload" })
                  }
                >
                  {state.name === "render_failed" ? "Retry preview" : "Reload settings"}
                </button>
              </p>
            )}
            {busy && state.name !== "rendering" && <p role="status">Saving preview…</p>}
            {state.message && (
              <p className="preview-success" role="status">
                <Check size={14} /> {state.message}
              </p>
            )}
            <div className="published-preview-actions">
              {published && (
                <button
                  className="preview-remove"
                  type="button"
                  disabled={!ready}
                  onClick={() => dispatch({ type: "unpublish", nonce: crypto.randomUUID() })}
                >
                  Remove preview
                </button>
              )}
              <div className="preview-primary-actions">
                <button
                  className={state.prepared ? "preview-secondary" : "preview-primary"}
                  type="button"
                  disabled={
                    !canPrepare ||
                    !state.draft.title.trim() ||
                    (state.draft.visual === "upload" && !state.draft.file && !state.draft.cover)
                  }
                  onClick={() => dispatch({ type: "prepare" })}
                >
                  Prepare preview
                </button>
                {state.prepared && (
                  <button
                    className="preview-primary"
                    type="button"
                    disabled={!ready || !state.draft.title.trim()}
                    onClick={() => dispatch({ type: "publish", nonce: crypto.randomUUID() })}
                  >
                    {published ? "Update public preview" : "Publish preview"}
                  </button>
                )}
              </div>
            </div>
          </footer>
        </>
      )}
    </section>
  );
}
