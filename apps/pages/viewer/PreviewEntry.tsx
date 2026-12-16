import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Image, Link2 } from "lucide-react";
import { expandedVisual } from "./expanded-preview.ts";
import {
  PublishedPreview,
  type PublishedPreviewSession,
  previewResponse,
  imagePath,
} from "./PublishedPreview.tsx";
import { previewVisuals } from "./published-preview-image.ts";
import { request } from "./request.ts";

export function PreviewEntry({
  pageId,
  projectId,
  onClick,
}: {
  pageId: string;
  projectId?: string;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
}) {
  const [thumbnail, setThumbnail] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setThumbnail(undefined);
    void request(`/api/link-preview?page=${encodeURIComponent(pageId)}`, { signal })
      .then((response) => {
        const value = previewResponse(response);
        if (!signal.aborted)
          setThumbnail(value.snapshot ? imagePath(pageId, projectId, value.revision) : null);
      })
      .catch(() => {}); // Status is optional. Opening the editor can retry.
    return () => controller.abort();
  }, [pageId, projectId]);
  return (
    <button type="button" className="page-preview-entry" onClick={onClick}>
      {thumbnail ? <img src={thumbnail} alt="" /> : <Image size={18} aria-hidden="true" />}
      <span>
        <strong>Link preview</strong>
        {thumbnail !== undefined && <span>{thumbnail ? "Published" : "Site default"}</span>}
      </span>
      <ChevronRight size={16} aria-hidden="true" />
    </button>
  );
}

// Mounted only with the same authority as the Share entry. Keep the
// original node, never an index into a potentially re-ordered document.
export function FigurePreviewAction({
  session,
  projectId,
}: {
  session: PublishedPreviewSession;
  projectId?: string;
}) {
  const [expanded, setExpanded] = useState(expandedVisual.value);
  const [source, setSource] = useState<Element | null>(null);
  const [choice, setChoice] = useState<Element | null>(null);
  useEffect(() => {
    const sub = expandedVisual.subscribe(setExpanded);
    return () => sub.unsubscribe();
  }, []);
  useEffect(() => {
    if (!expanded) return;
    const { source } = expanded;
    const check = () =>
      setChoice(
        previewVisuals(document, session.pageId).find(
          ({ node }) => node === source || node.contains(source) || source.contains(node),
        )?.node ?? null,
      );
    check();
    const view = source.closest("[data-view-id]");
    if (!view) return;
    const observer = new MutationObserver(check);
    observer.observe(view, {
      attributes: true,
      attributeFilter: ["data-preview-asset", "data-chart-status"],
      subtree: true,
    });
    return () => observer.disconnect();
  }, [expanded, session.pageId]);
  if (source)
    return (
      <PublishedPreview
        session={session}
        projectId={projectId}
        initialSource={source}
        onBack={() => setSource(null)}
      />
    );
  if (
    !expanded ||
    !choice ||
    !(choice.contains(expanded.source) || expanded.source.contains(choice))
  )
    return null;
  return createPortal(
    <div className="figure-preview-action" contentEditable={false}>
      <button
        type="button"
        onClick={() => {
          expanded.close();
          setSource(choice);
        }}
      >
        <Link2 size={16} />
        Use as link preview
      </button>
    </div>,
    expanded.container,
  );
}
