import { markerType } from "../model/node-registry.mjs";
import * as A from "@automerge/automerge/slim";
import { history } from "wordgard/history";
import { GardSelection } from "wordgard/state";
import { PagesDataframe, PagesImage } from "./wordgard-model.ts";
import {
  IMAGE_MAX_BYTES,
  IMAGE_MEDIA_TYPES,
  imageAssetUrl,
  validAssetId,
} from "../shared/image-assets.mjs";
import {
  DATAFRAME_BLOCK,
  DATASET_MAX_BYTES,
  PARQUET_MEDIA_TYPE,
  dataframeAttrs,
  isParquetFile,
  titleFromFile,
} from "../shared/dataset-assets.mjs";

export type FileTransferLike =
  | {
      files?: ArrayLike<File> | Iterable<File> | null;
      items?:
        | ArrayLike<{ kind: string; getAsFile(): File | null }>
        | Iterable<{ kind: string; getAsFile(): File | null }>
        | null;
    }
  | null
  | undefined;
export type ImageUploadDoc = import("../types/pages.d.ts").PageDoc;
export type ImageUploadReplica = {
  doc: A.Doc<ImageUploadDoc>;
  pageId?: string;
  alive?: boolean;
  canWrite?: boolean;
};
export type OffsetMapLike = {
  wgToAm: Record<number, number>;
  amToWg: Record<number, number>;
};
export type SelectionLike = {
  anchor: number;
  head: number;
  to: number;
};
export type EditorLike = {
  state: { readOnly?: boolean; selection: SelectionLike };
  dispatch: (spec: Record<string, unknown>) => unknown;
};
export type ImageInsertionTarget = {
  pageId: string;
  id: string;
  object: A.ObjID;
  anchor: A.Cursor | null;
  selection: { anchor: A.Cursor | null | undefined; head: A.Cursor | null | undefined };
};
export type UploadedPageAsset = {
  asset_id: string;
  url: string;
  mime_type: string;
  [key: string]: unknown;
};
export type ImageUploadPendingState = {
  pending: true;
  message: string;
  retryable: false;
  target: ImageInsertionTarget;
  preview: string | null;
  name: string;
};
export type ImageUploadState =
  | ImageUploadPendingState
  | { pending: false; message: string; retryable: boolean }
  | null;
export type ImageUploadJob = {
  file: File;
  target: ImageInsertionTarget;
  preview: string | null;
  asset?: UploadedPageAsset;
};

export const IMAGE_ACCEPT = IMAGE_MEDIA_TYPES.join(",");

const pathFor = (id: string): ["blocks", string, "richText"] => ["blocks", id, "richText"];
const unavailable = () =>
  Error("The insertion point changed. Choose where to add the image again.");

export function imageFiles(transfer: FileTransferLike): File[] {
  const files = Array.from(transfer?.files ?? []);
  if (!files.length)
    for (const item of Array.from(transfer?.items ?? [])) {
      const file = item.kind === "file" && item.getAsFile();
      if (file) files.push(file);
    }
  return files.filter(
    (file) =>
      file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|svg|heic|avif)$/i.test(file.name),
  );
}

/**
 * Files a Page body accepts from paste or drop: images, and Parquet
 * datasets, which land as a dataframe node. Comments take images only.
 */
export function uploadFiles(transfer: FileTransferLike): File[] {
  const files = Array.from(transfer?.files ?? []);
  if (!files.length)
    for (const item of Array.from(transfer?.items ?? [])) {
      const file = item.kind === "file" && item.getAsFile();
      if (file) files.push(file);
    }
  const images = new Set(imageFiles({ files }));
  return files.filter((file) => images.has(file) || isParquetFile(file));
}

/**
 * validateImageFile, or for a Parquet file, the dataset size limit.
 */
export function validateUploadFile(
  file: { type: string; name: string; size: number } | null | undefined,
) {
  if (!isParquetFile(file)) return validateImageFile(file);
  if (!file || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > DATASET_MAX_BYTES)
    throw Error("Choose a Parquet file smaller than 5 MiB.");
}

/**
 * The checks the asset endpoint applies, run before uploading: a PNG, JPEG
 * or WebP under IMAGE_MAX_BYTES. Throws a message for people.
 */
export function validateImageFile(
  file: { type: string; name: string; size: number } | null | undefined,
) {
  if (
    !file ||
    (!IMAGE_MEDIA_TYPES.includes(file.type) &&
      !(
        ["", "application/octet-stream"].includes(file.type) &&
        /\.(png|jpe?g|webp)$/i.test(file.name)
      ))
  )
    throw Error("Choose a PNG, JPEG, or WebP image.");
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > IMAGE_MAX_BYTES)
    throw Error("Choose an image smaller than 5 MiB.");
}

/**
 * A native position that sticks to the character before it: text typed at the
 * position lands after the anchor, so whatever is placed there later stays
 * where it was chosen. `null` stands for the start of the text.
 *
 * Offsets are UTF-16 units. The anchor is the first unit of the character
 * before, so an astral character (a surrogate pair) is never split.
 */
function anchorBefore(
  doc: A.Doc<ImageUploadDoc>,
  path: ["blocks", string, "richText"],
  offset: number,
): A.Cursor | null {
  if (offset <= 0) return null;
  const text = textAt(doc, path);
  const low = text.charCodeAt(offset - 1);
  const pair =
    offset >= 2 && low >= 0xdc00 && low <= 0xdfff && (text.codePointAt(offset - 2) ?? 0) > 0xffff;
  return A.getCursor(doc, path, offset - (pair ? 2 : 1), "after");
}
/**
 * The current offset just after an `anchorBefore` anchor's character, or
 * null once that character is gone.
 */
function resolveAnchor(
  doc: A.Doc<ImageUploadDoc>,
  path: ["blocks", string, "richText"],
  anchor: A.Cursor | null,
): number | null {
  if (anchor === null) return 0;
  try {
    const before = A.getCursorPosition(doc, path, anchor);
    if (A.getCursor(doc, path, before, "after") !== anchor) return null;
    const point = textAt(doc, path).codePointAt(before);
    return point === undefined ? null : before + (point > 0xffff ? 2 : 1);
  } catch {
    return null;
  }
}

const textAt = (doc: A.Doc<ImageUploadDoc>, path: ["blocks", string, "richText"]): string =>
  doc.blocks?.[path[1]]?.richText ?? "";

/**
 * Alt text for an uploaded file: its name without the extension.
 */
export const imageAlt = (file: { name?: unknown } | null | undefined): string =>
  String(file?.name ?? "Image")
    .replace(/\.[^.]+$/, "")
    .slice(0, 1024);

// Capture a native cursor before opening a picker or starting a network request.
// Screen coordinates and editor offsets are not stable while peers keep editing.
//
// The insertion point and the person's selection are both anchored to the
// character before them. Typing at the paste point then goes after the pending
// image, and the uploader can tell whether the selection moved while it waited.

export function captureImageInsertion(
  replica: ImageUploadReplica,
  id: string,
  editor: EditorLike,
  map: OffsetMapLike | null | undefined,
  position: number = editor.state.selection.to,
): ImageInsertionTarget {
  const doc = replica.doc,
    pageId = replica.pageId ?? doc?.page_id,
    offset = map?.wgToAm[position],
    block = doc?.blocks?.[id],
    object = block && A.getObjectId(block, "richText");
  if (
    !pageId ||
    !doc ||
    doc.page_id !== pageId ||
    replica.alive === false ||
    replica.canWrite === false ||
    editor.state.readOnly ||
    !block ||
    !object ||
    !Number.isSafeInteger(offset) ||
    offset === undefined ||
    offset < 0 ||
    offset > block.richText.length
  )
    throw unavailable();
  const path = pathFor(id),
    { anchor, head } = editor.state.selection;

  const native = (pos: number) => {
    const at = map?.wgToAm[pos];
    return at !== undefined && Number.isSafeInteger(at) ? anchorBefore(doc, path, at) : undefined;
  };
  return {
    pageId,
    id,
    object,
    anchor: anchorBefore(doc, path, offset),
    selection: { anchor: native(anchor), head: native(head) },
  };
}

function resolvePosition(
  doc: A.Doc<ImageUploadDoc>,
  target: ImageInsertionTarget,
  anchor: A.Cursor | null,
  map: OffsetMapLike | null | undefined,
): number | null {
  const offset = resolveAnchor(doc, pathFor(target.id), anchor);
  if (offset === null) return null;
  const position = map?.amToWg[offset];
  return position !== undefined && Number.isSafeInteger(position) ? position : null;
}

export function resolveImageInsertion(
  rawReplica: unknown,
  rawTarget: unknown,
  rawMap: unknown,
): number {
  const replica = rawReplica as ImageUploadReplica | null | undefined;
  const target = rawTarget as ImageInsertionTarget | null | undefined;
  const map = rawMap as OffsetMapLike | null | undefined;
  if (!replica || !target) throw unavailable();
  const doc = replica.doc,
    block = doc?.blocks?.[target.id];
  if (
    replica.alive === false ||
    replica.canWrite === false ||
    (replica.pageId ?? doc?.page_id) !== target.pageId ||
    doc?.page_id !== target.pageId ||
    !block ||
    A.getObjectId(block, "richText") !== target.object
  )
    throw unavailable();
  const position = resolvePosition(doc, target, target.anchor, map);
  if (position === null) throw unavailable();
  return position;
}

/**
 * Where the caret goes once a pending image is inserted at `position`.
 *
 * If the person's selection is where it was when they pasted, dropped or
 * picked the image, the caret moves to just after the image, so the next
 * keystroke follows it. If they typed or moved the caret while it uploaded,
 * the selection is theirs: return null and let the editor map it through the
 * insertion.
 */
export function caretAfterImage(
  replica: unknown,
  target: unknown,
  map: unknown,
  selection: unknown,
  position: number,
):
  | ((
      _cx: import("wordgard/state").GardSelection.Context,
      changes: import("wordgard/doc").ChangeSet,
    ) => GardSelection)
  | null {
  if (!selectionUnmoved(replica, target, map, selection)) return null;
  return (_cx, changes) => GardSelection.cursor(changes.mapPos(position, 1));
}

/**
 * Whether `selection` is still the one captured with `target`
 * (captureImageInsertion): the person hasn't typed or moved it since.
 */
export function selectionUnmoved(
  rawReplica: unknown,
  rawTarget: unknown,
  rawMap: unknown,
  rawSelection: unknown,
): boolean {
  const replica = rawReplica as ImageUploadReplica | null | undefined;
  const target = rawTarget as ImageInsertionTarget | null | undefined;
  const map = rawMap as OffsetMapLike | null | undefined;
  const selection = rawSelection as { anchor: number; head: number } | null | undefined;
  if (!replica || !target || !selection) return false;
  const captured = target.selection;
  if (captured?.anchor === undefined || captured?.head === undefined) return false;
  const doc = replica.doc,
    anchor = resolvePosition(doc, target, captured.anchor, map),
    head = resolvePosition(doc, target, captured.head, map);
  return anchor !== null && anchor === selection.anchor && head === selection.head;
}

export async function uploadPageImage(
  pageId: string,
  file: File,
  signal?: AbortSignal,
  request: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<UploadedPageAsset> {
  const dataset = isParquetFile(file);
  const response = await request(`/api/pages/${encodeURIComponent(pageId)}/assets`, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": dataset ? PARQUET_MEDIA_TYPE : file.type || "application/octet-stream",
    },
    body: file,
    signal,
  });
  const result = (await response.json()) as UploadedPageAsset & {
    error?: { message?: unknown } | string;
  };
  if (!response.ok) {
    const errObj =
      result.error && typeof result.error === "object"
        ? (result.error as { message?: unknown })
        : null;
    throw Error(
      String(errObj?.message ?? result.error ?? `Image upload failed (${response.status}).`),
    );
  }
  const assetId = result.asset_id;
  if (
    !validAssetId(assetId) ||
    result.url !== imageAssetUrl(pageId, assetId) ||
    (dataset
      ? result.mime_type !== PARQUET_MEDIA_TYPE
      : !IMAGE_MEDIA_TYPES.includes(result.mime_type))
  )
    throw Error("The server returned an invalid image reference.");
  return result;
}

/**
 * The image leaf an uploaded image inserts at the captured cursor.
 * `count(replica, id)` reports how many copies the block holds, so the
 * uploader can confirm its one insertion landed.
 */
function imageInsertion(file: File, asset: UploadedPageAsset) {
  const alt = imageAlt(file);
  return {
    node: PagesImage.of({ src: asset.url, alt, title: null }),

    count: (replica: ImageUploadReplica, id: string) =>
      A.spans(replica.doc, pathFor(id)).filter((span) => {
        if (span.type !== "block" || markerType(span.value) !== "image") return false;
        const attrs = span.value.attrs as { src?: unknown } | undefined;
        return String(attrs?.src) === asset.url;
      }).length,
  };
}

/**
 * The dataframe node a dataset upload inserts at the captured cursor.
 */
function dataframeInsertion(file: File, asset: UploadedPageAsset) {
  const { title, ...attrs } = dataframeAttrs({
    src: asset.url,
    media_type: PARQUET_MEDIA_TYPE,
    title: titleFromFile(file),
  });

  const nodeAttrs: Record<string, unknown> = { ...attrs };
  // An absent title is no attr at all, as insert_node writes it.
  if (title) nodeAttrs.title = title;
  return {
    node: PagesDataframe.of(nodeAttrs),

    count: (replica: ImageUploadReplica, id: string) =>
      A.spans(replica.doc, pathFor(id)).filter((span) => {
        if (span.type !== "block" || markerType(span.value) !== DATAFRAME_BLOCK) return false;
        const spanAttrs = span.value.attrs as { src?: unknown } | undefined;
        return String(spanAttrs?.src) === asset.url;
      }).length,
  };
}

// The pending File and retry state stay local. Only the completed, stable asset
// reference enters the document, through the same undoable transaction as
// typing: an image leaf, or a dataframe node for a dataset.

export function createImageUploader({
  replica,
  getEditor,
  getMap,
  isCurrent,
  onState,
  upload = uploadPageImage,
}: {
  replica: ImageUploadReplica;
  getEditor: () => EditorLike | null | undefined;
  getMap: () => OffsetMapLike | null | undefined;
  isCurrent: () => boolean;
  onState: (state: ImageUploadState) => void;
  upload?: (pageId: string, file: File, signal: AbortSignal) => Promise<UploadedPageAsset>;
}) {
  let alive = true;

  let job: ImageUploadJob | null = null;

  let abort: AbortController | null = null;
  const current = () =>
    alive && isCurrent() && replica.alive !== false && replica.canWrite !== false;
  // A data: URL of the chosen file shows it at the insertion point while it
  // uploads (the page CSP allows data: images, not blob:). Dropped when the
  // job ends; the page then shows the stored asset.

  const release = (attempt: ImageUploadJob | null) => {
    if (attempt) attempt.preview = null;
  };

  const uploading = (file: File) =>
    isParquetFile(file) ? "Uploading dataset…" : "Uploading image…";

  const readPreview = (attempt: ImageUploadJob) => {
    if (typeof FileReader !== "function" || isParquetFile(attempt.file)) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (job !== attempt || !abort || typeof reader.result !== "string") return;
      attempt.preview = reader.result;
      onState({
        pending: true,
        message: uploading(attempt.file),
        retryable: false,
        target: attempt.target,
        preview: attempt.preview,
        name: String(attempt.file?.name ?? ""),
      });
    };
    reader.readAsDataURL(attempt.file);
  };
  const cancel = () => {
    abort?.abort();
    abort = null;
    release(job);
    job = null;
    if (alive) onState(null);
  };

  async function run(attempt: ImageUploadJob) {
    if (!current() || job !== attempt) return;
    const controller = new AbortController();
    abort = controller;
    onState({
      pending: true,
      message: uploading(attempt.file),
      retryable: false,
      target: attempt.target,
      preview: attempt.preview ?? null,
      name: String(attempt.file?.name ?? ""),
    });
    try {
      validateUploadFile(attempt.file);
      resolveImageInsertion(replica, attempt.target, getMap());
      const asset = await upload(attempt.target.pageId, attempt.file, controller.signal);
      if (controller.signal.aborted || !current() || job !== attempt) return;
      attempt.asset = asset;
      const editor = getEditor();
      if (!editor || editor.state.readOnly) throw unavailable();
      const position = resolveImageInsertion(replica, attempt.target, getMap());
      const dataset = isParquetFile(attempt.file);
      const insertion = dataset
        ? dataframeInsertion(attempt.file, asset)
        : imageInsertion(attempt.file, asset);
      const count = () => insertion.count(replica, attempt.target.id);
      const before = count();
      editor.dispatch({
        changes: { from: position, insert: [insertion.node], fit: true },
        // A dataframe is a block; the caret stays where the person left it.
        selection:
          (!dataset &&
            caretAfterImage(replica, attempt.target, getMap(), editor.state.selection, position)) ||
          undefined,
        userEvent: dataset ? "input.dataframe" : "input.image",
        annotations: history.isolate.of(true),
      });
      // The editor reports rejected canonical writes through its exception sink.
      // Do not silently clear upload status if that transaction was rolled back.
      if (count() !== before + 1)
        throw Error(
          `The ${dataset ? "dataset" : "image"} uploaded but wasn't inserted. Choose its position again.`,
        );
      job = null;
      abort = null;
      onState(null);
      release(attempt);
    } catch (error) {
      if (controller.signal.aborted || !alive || job !== attempt) return;
      // Once dispatch may have run, require a new placement rather than risking
      // a duplicate insertion after an ambiguous editor failure.
      let retryable = current() && !attempt.asset;
      try {
        validateUploadFile(attempt.file);
        resolveImageInsertion(replica, attempt.target, getMap());
      } catch {
        retryable = false;
      }
      abort = null;
      const err = error as { message?: unknown } | null | undefined;
      onState({
        pending: false,
        message: String(err?.message ?? "Image upload failed.").slice(0, 240),
        retryable,
      });
    }
  }
  return {
    start(files: readonly File[], target: ImageInsertionTarget) {
      if (!current()) return;
      if (abort) return;
      if (files.length !== 1) {
        job = null;
        onState({ pending: false, message: "Add one file at a time.", retryable: false });
        return;
      }
      release(job);
      job = { file: files[0], target, preview: null };
      const running = run(job);
      try {
        validateUploadFile(files[0]);
        readPreview(job);
      } catch {}
      return running;
    },
    retry() {
      if (job && !job.asset && !abort) return run(job);
    },
    cancel,
    destroy() {
      alive = false;
      cancel();
    },
  };
}
