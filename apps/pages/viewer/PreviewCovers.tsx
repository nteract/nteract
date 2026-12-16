import { useEffect, useRef, useState } from "react";
import { FileText, Image, Type, Upload } from "lucide-react";
import { imageAssetUrl } from "../shared/image-assets.ts";
import { previewDiagram } from "./preview-diagram.ts";
import { chartSnapshot, pngDataUrl } from "./chart-snapshots.ts";
import type { PreviewVisualChoice } from "./published-preview-image.ts";
import type { PreviewDraft, PreviewEditorEvent } from "./published-preview-state.ts";

function Thumbnail({ choice }: { choice: PreviewVisualChoice }) {
  const [src, setSrc] = useState(choice.src);
  const holder = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (choice.src || !holder.current) return;
    const controller = new AbortController();
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void (async () => {
        if (choice.kind === "Chart") {
          const snap = await chartSnapshot(choice.node, { scale: 1 });
          if (snap && !controller.signal.aborted) setSrc(pngDataUrl(snap.bytes));
        } else {
          const svg = choice.node.querySelector(":scope > svg");
          if (!svg) return;
          const { width, height } = svg.getBoundingClientRect();
          const canvas = await previewDiagram(
            svg,
            width,
            height,
            Math.min(1, 160 / Math.max(1, width)),
          );
          if (!controller.signal.aborted) setSrc(canvas.toDataURL());
        }
      })().catch(() => {}); // A failed thumbnail still has a labelled button.
    });
    observer.observe(holder.current);
    return () => {
      controller.abort();
      observer.disconnect();
    };
  }, [choice]);
  return (
    <span ref={holder}>{src ? <img src={src} loading="lazy" alt="" /> : <Image size={18} />}</span>
  );
}

const layouts = [
  ["fit", "Fit", "Fit whole image"],
  ["fill", "Fill", "Fill the card"],
  ["caption", "Caption", "Title below"],
] as const;

export function PreviewCovers({
  pageId,
  visuals,
  savedCover,
  draft,
  dispatch,
  quick,
  hasPage,
  disabled,
  groupName,
}: {
  pageId: string;
  visuals: PreviewVisualChoice[];
  savedCover?: PreviewDraft["cover"];
  draft: PreviewDraft;
  dispatch: (event: PreviewEditorEvent) => void;
  quick: boolean;
  hasPage: boolean;
  disabled: boolean;
  groupName: string;
}) {
  const [show, setShow] = useState(!quick);
  const { visual, cover, file } = draft;
  const choice = visuals.find((item) => item.id === visual);
  const kinds = visuals.map((item) => item.kind);
  const fileInput = useRef<HTMLInputElement>(null);
  const choose = (visual: string) => dispatch({ type: "choose_visual", visual });
  const name =
    choice?.label ??
    (visual === "page" ? "First screen" : file?.name || cover?.name || "Title only");
  return (
    <div className="preview-covers">
      <div className="preview-cover-heading">
        <strong>Cover</strong>
        <small title={name}>{name}</small>
        {!show && (
          <button type="button" onClick={() => setShow(true)}>
            Change
          </button>
        )}
      </div>
      {show && (
        <div className="preview-choices" role="group" aria-label="Cover">
          <button
            type="button"
            disabled={disabled}
            aria-pressed={visual === "text"}
            onClick={() => choose("text")}
          >
            <span>
              <Type size={18} />
            </span>
            Title
          </button>
          {savedCover && (
            <button
              type="button"
              aria-pressed={!!cover}
              disabled={disabled}
              onClick={() => choose("saved")}
              title="Restore published cover"
            >
              <span>
                <img alt="" src={imageAssetUrl(pageId, savedCover.asset_id)} />
              </span>
              Saved
            </button>
          )}
          {visuals.map((item, index) => (
            <button
              type="button"
              key={item.id}
              aria-label={item.label}
              title={item.label}
              disabled={disabled}
              aria-pressed={visual === item.id}
              onClick={() => choose(item.id)}
            >
              <Thumbnail choice={item} />
              {item.kind}
              {kinds.indexOf(item.kind) !== kinds.lastIndexOf(item.kind) &&
                " " + kinds.slice(0, index + 1).filter((kind) => kind === item.kind).length}
            </button>
          ))}
          {hasPage && (
            <button
              type="button"
              disabled={disabled}
              aria-pressed={visual === "page"}
              onClick={() => choose("page")}
            >
              <span>
                <FileText size={18} />
              </span>
              Page
            </button>
          )}
          <button
            type="button"
            disabled={disabled}
            aria-pressed={visual === "upload" && !cover}
            onClick={() => fileInput.current?.click()}
          >
            <span>
              <Upload size={17} />
            </span>
            Upload
          </button>
          <input
            hidden
            ref={fileInput}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            aria-label="Cover image"
            disabled={disabled}
            onChange={(e) => {
              dispatch({ type: "choose_cover", file: e.target.files?.[0] });
              e.target.value = "";
            }}
          />
        </div>
      )}
      {visual === "page" && (
        <p className="preview-notice">
          This includes Page text. Check every line before publishing.
        </p>
      )}
      {choice?.kind === "Figure" && (
        <p className="preview-notice">Saved figure without your interactive changes.</p>
      )}
      {visual !== "text" && (
        <fieldset className="preview-layout" disabled={disabled}>
          <legend className="sr-only">Cover layout</legend>
          {layouts.map(([value, title, label]) => (
            <label key={value} title={label}>
              <input
                type="radio"
                value={value}
                name={groupName}
                aria-label={label}
                checked={draft.layout === value}
                onChange={() => dispatch({ type: "choose_layout", layout: value })}
              />
              <i className={"preview-" + value + "-icon"} />
              {title}
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}
