import {
  type ImageViewerHandle,
  type ImageViewerItem,
  mountImageViewer,
} from "./components/image-viewer";
import type { Column, ColumnType, TableData } from "./table-types";

const IMAGE_THUMB_CAP = 6; // max thumbnails rendered per List<Image> cell; rest collapse to "+N"

export function typeIconChar(ct: ColumnType): string {
  return ct === "numeric" ? "#" : ct === "boolean" ? "◉" : ct === "timestamp" ? "◷" : "Aa";
}

/**
 * Sniff a known image MIME type from the first few bytes. We only render
 * formats a browser can decode natively in <img>; unknown shapes degrade
 * to a byte-count placeholder so we don't ship garbage to the decoder.
 */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function getImageChunks(raw: unknown): Uint8Array[] {
  return Array.isArray(raw) ? (raw as Uint8Array[]) : raw instanceof Uint8Array ? [raw] : [];
}

export function createImageObjectUrl(bytes: Uint8Array, mime: string): string {
  // `bytes.buffer` is typed `ArrayBufferLike` (could be SharedArrayBuffer)
  // in lib.dom.d.ts; `slice()` returns a fresh ArrayBuffer-backed view.
  return URL.createObjectURL(new Blob([bytes.slice() as Uint8Array<ArrayBuffer>], { type: mime }));
}

/**
 * Revoke any blob URLs attached to <img> children of `cellEl`. Called
 * before clearing the cell on rerender so the virtual scroll recycler
 * doesn't leak object URLs as it shuffles rows.
 */
export function revokeCellBlobUrls(cellEl: HTMLElement): void {
  const imgs = cellEl.querySelectorAll<HTMLImageElement>("img[data-sift-blob-url]");
  for (const img of imgs) {
    const url = img.dataset.siftBlobUrl;
    if (url) URL.revokeObjectURL(url);
  }
}

/** Thumbnail strip for an image cell's byte chunks; `str` when there are none. */
export function renderImageChunks(cellEl: HTMLDivElement, chunks: Uint8Array[], str: string): void {
  if (chunks.length === 0) {
    cellEl.textContent = str;
    return;
  }
  cellEl.classList.add("sift-cell-image");
  const visible = chunks.slice(0, IMAGE_THUMB_CAP);
  for (let imageIndex = 0; imageIndex < visible.length; imageIndex++) {
    const bytes = visible[imageIndex];
    const mime = sniffImageMime(bytes);
    if (!mime) {
      // Unknown payload — keep the strip dense; show a small marker
      // so a malformed item doesn't push the rest off the row.
      const span = document.createElement("span");
      span.className = "sift-cell-image-fallback";
      span.textContent = `${bytes.length}b`;
      cellEl.appendChild(span);
      continue;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sift-cell-image-thumb-button";
    button.dataset.siftImageIndex = String(imageIndex);
    button.setAttribute("aria-label", "Open image");
    const img = document.createElement("img");
    img.className = "sift-cell-image-thumb";
    img.alt = "";
    img.decoding = "async";
    img.loading = "lazy";
    const url = createImageObjectUrl(bytes, mime);
    img.src = url;
    img.dataset.siftBlobUrl = url;
    button.appendChild(img);
    cellEl.appendChild(button);
  }
  if (chunks.length > IMAGE_THUMB_CAP) {
    const more = document.createElement("span");
    more.className = "sift-cell-image-more";
    more.textContent = `+${chunks.length - IMAGE_THUMB_CAP}`;
    cellEl.appendChild(more);
  }
}

/** A windowed cell whose data row has not arrived: one skeleton bar, no text. */
export function renderPlaceholderCell(cellEl: HTMLDivElement): void {
  revokeCellBlobUrls(cellEl);
  cellEl.textContent = "";
  cellEl.className = "sift-cell sift-cell-skeleton";
  const bar = document.createElement("span");
  bar.className = "sift-skeleton-bar";
  cellEl.appendChild(bar);
}

export type RenderCellContext = {
  columns: readonly Column[];
  data: TableData;
  isTruncated: (dataRow: number, colIndex: number) => boolean;
  requestImage?: (dataRow: number, colIndex: number) => Promise<Uint8Array[] | null>;
  isRowStillAssigned?: (rowEl: HTMLElement | null, dataRow: number) => boolean;
};

export function renderCell(
  cellEl: HTMLDivElement,
  dataRow: number,
  colIndex: number,
  ctx: RenderCellContext,
): void {
  if (dataRow < 0) {
    renderPlaceholderCell(cellEl);
    return;
  }
  const col = ctx.columns[colIndex];
  const raw = ctx.data.getCellRaw(dataRow, colIndex);
  const str = ctx.data.getCell(dataRow, colIndex);

  // Revoke any blob URL previously rendered into this cell before we
  // wipe the children — virtual scroll recycles cells, so leftover URLs
  // would leak unless we revoke at the same moment we drop the <img>.
  revokeCellBlobUrls(cellEl);
  // Clear previous content
  cellEl.textContent = "";
  cellEl.className = "sift-cell";
  // Apply the soft-fade affordance when this text cell's natural height
  // exceeded the collapsed cap. `computeRowHeight` writes `lastTruncated`
  // alongside `lastHeight` so we don't have to re-run pretext here.
  if (ctx.isTruncated(dataRow, colIndex)) {
    cellEl.classList.add("sift-cell-truncated");
  }

  // Null values get a distinct badge regardless of column type
  if (raw == null) {
    const badge = document.createElement("span");
    badge.className = "sift-badge sift-badge-null";
    badge.textContent = "null";
    cellEl.appendChild(badge);
    return;
  }

  switch (col.columnType) {
    case "boolean": {
      const badge = document.createElement("span");
      badge.className = raw ? "sift-badge sift-badge-true" : "sift-badge sift-badge-false";
      badge.textContent = raw ? "Yes" : "No";
      cellEl.appendChild(badge);
      break;
    }
    case "timestamp": {
      cellEl.textContent = str;
      cellEl.classList.add("sift-cell-timestamp");
      break;
    }
    case "image": {
      if (ctx.requestImage) {
        // Bytes arrive separately; render the shell now and fill it only if
        // this pooled row still shows the same data row when they land.
        cellEl.classList.add("sift-cell-image");
        const rowEl = cellEl.parentElement;
        ctx.requestImage(dataRow, colIndex).then(
          (chunks) => {
            if (!ctx.isRowStillAssigned?.(rowEl, dataRow)) return;
            revokeCellBlobUrls(cellEl);
            cellEl.textContent = "";
            renderImageChunks(cellEl, chunks ?? [], str);
          },
          () => {},
        );
        break;
      }
      // wasm-table-data normalizes both HF `Image` and `List<Image>` to
      // an array of byte chunks; HF `Image` is just an array of length 1.
      renderImageChunks(cellEl, getImageChunks(raw), str);
      break;
    }
    default:
      if (col.columnType === "numeric") {
        cellEl.classList.add("sift-cell-numeric");
      }
      if (
        Array.isArray(raw) &&
        raw.length > 0 &&
        raw.every((item) => !Array.isArray(item) && (typeof item !== "object" || item === null))
      ) {
        cellEl.classList.add("sift-cell-list");
        for (const item of raw) {
          const badge = document.createElement("span");
          badge.className = "sift-badge sift-badge-list-item";
          badge.textContent = item == null ? "null" : String(item);
          cellEl.appendChild(badge);
        }
      } else {
        cellEl.textContent = str;
      }
  }
}

export type ImageViewerController = {
  show(dataRow: number, colIndex: number, imageIndex: number): void;
  dismiss(): void;
};

export type ImageViewerControllerDeps = {
  getColumns: () => readonly Column[];
  getData: () => TableData;
  isDestroyed: () => boolean;
  requestImage?: (dataRow: number, colIndex: number) => Promise<Uint8Array[] | null>;
};

export function createImageViewerController(
  deps: ImageViewerControllerDeps,
): ImageViewerController {
  let activeImageViewer: ImageViewerHandle | null = null;

  function dismiss() {
    if (!activeImageViewer) return;
    activeImageViewer.unmount();
    activeImageViewer = null;
  }

  function getImageViewerItems(chunks: Uint8Array[]): ImageViewerItem[] {
    return chunks.flatMap((bytes, sourceIndex) => {
      const mime = sniffImageMime(bytes);
      return mime ? [{ bytes, mime, sourceIndex }] : [];
    });
  }

  function openImageViewer(chunks: Uint8Array[], colIndex: number, imageIndex: number) {
    const items = getImageViewerItems(chunks);
    if (items.length === 0) return;
    const initialIndex = items.findIndex((item) => item.sourceIndex === imageIndex);
    if (initialIndex < 0) return;

    dismiss();
    activeImageViewer = mountImageViewer({
      items,
      initialIndex,
      columnLabel: deps.getColumns()[colIndex]?.label ?? "Image",
    });
  }

  function show(dataRow: number, colIndex: number, imageIndex: number) {
    if (deps.requestImage) {
      deps.requestImage(dataRow, colIndex).then(
        (chunks) => {
          if (!deps.isDestroyed() && chunks) openImageViewer(chunks, colIndex, imageIndex);
        },
        () => {},
      );
      return;
    }
    openImageViewer(
      getImageChunks(deps.getData().getCellRaw(dataRow, colIndex)),
      colIndex,
      imageIndex,
    );
  }

  return { show, dismiss };
}
